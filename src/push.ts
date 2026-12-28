import webpush from "web-push";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import type { Db } from "./db.js";
import { appendEvent, HUMAN_FACING_KINDS, listEventsOfKinds, SKIM_TASK_SQL } from "./events.js";
import { recheckGotNoAnswer } from "./harness-containment.js";
import type { QuarantineKind } from "./quarantine.js";
import { isQuietHours } from "./quiet-hours.js";
import { getTask, isLandingQuestion, rowToTask, type Task, type TaskRow, taskTierNamesSql } from "./tasks.js";

/** A browser's Web Push registration (the standard PushSubscription shape,
 *  flattened) — endpoint is the push service URL, p256dh/auth the keys
 *  needed to encrypt a payload to it. */
export interface PushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export function listPushSubscriptions(db: Db): PushSubscription[] {
  return db.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions").all() as PushSubscription[];
}

export function removePushSubscription(db: Db, endpoint: string): void {
  db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
}

export function savePushSubscription(db: Db, sub: PushSubscription): void {
  db.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES (@endpoint, @p256dh, @auth)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
  ).run(sub);
}

/** What a notification says and where tapping it goes — never HTML/markup,
 *  just the three fields the Web Push payload and the service worker's
 *  `notificationclick` handler both need (issue #14). */
export interface PushPayload {
  title: string;
  body: string;
  /** App-relative path the service worker opens on tap (deep link). */
  url: string;
}

/** The Web Push-facing seam (issue #14): sending a notification is never
 *  entrusted to inline fetch calls, only to this — an external API is a
 *  system boundary (mocking.md), faked in tests, real `web-push` for real. */
export interface PushClient {
  send(subscription: PushSubscription, payload: PushPayload): Promise<void>;
}

/** A question task's push notification content (issue #14): title is the
 *  question itself, body the purpose a human needs to decide, url a deep
 *  link the service worker opens straight into that single question's
 *  answer view on tap. A landing question (PR merge or purely-local land)
 *  instead lands on the board root: the merge decision belongs after the
 *  log skim, so the push must not open its answer view (ADR 0190). */
export function buildQuestionPushPayload(task: Task): PushPayload {
  return { title: task.title, body: task.purpose, url: isLandingQuestion(task) ? "/" : `/?question=${task.id}` };
}

/** An agent-registered human task's push notification content (issue #116):
 *  title is the task, body its purpose — the same shape as a question's, since
 *  a human child blocks its parent the same way (GLOSSARY.md's Quiet hours).
 *  Unlike a question there is no single-task answer view to deep-link into: the
 *  WebUI has no dedicated your-tasks screen yet (its `humanTasks` slice renders
 *  empty — public/index.html), so the url lands on the board root, the same "/"
 *  the morning digest itself uses. When a your-tasks view exists this is the
 *  one place to repoint. */
export function buildHumanTaskPushPayload(task: Task): PushPayload {
  return { title: task.title, body: task.purpose, url: "/" };
}

/** Question tasks the human hasn't been pushed about yet — no row in
 *  question_notifications (issue #14) and still todo. A question answered
 *  directly on the board (bypassing the push deep link) before the next
 *  poll must not still count here — it would both re-push a resolved
 *  question and inflate the morning digest's "N questions" figure.
 *  ADR 0537 決定7: an unobservable containment stop closes by itself when the board's re-check passes, so it counts only once a re-check got no answer. */
export function listUnnotifiedQuestions(db: Db): Task[] {
  const rows = db
    .prepare(
      `SELECT t.*, ${taskTierNamesSql("t")} FROM tasks t
       LEFT JOIN question_notifications n ON n.task_id = t.id
       WHERE t.type = 'question' AND t.status = 'todo' AND n.task_id IS NULL
       ORDER BY t.created_at`,
    )
    .all() as TaskRow[];
  return rows
    .map(rowToTask)
    .filter(({ id, question_quarantine_kind }) => question_quarantine_kind !== ("harnessContainmentUnobservable" satisfies QuarantineKind) || recheckGotNoAnswer(db, id));
}

/** ADR 0535 決定5: the one question quiet hours do not hold back —— the protected branch's CI needs the human. */
const goesOutInQuietHours = (question: Task): boolean => question.question_quarantine_kind === ("protectedBranchCi" satisfies QuarantineKind);

/** ADR 0535 決定6: how many open questions were pushed during quiet hours since the last digest, which the next one counts again. The push itself
 *  records it, so a later change of the timezone or the quiet hours does not reclassify it. */
function countQuestionsSentInQuietHours(db: Db): number {
  return listEventsOfKinds(db, ["question_pushed_in_quiet_hours"], { after: getDigestCursor(db) }).filter(({ task_id }) => getTask(db, task_id!)!.status === "todo").length;
}

export function markQuestionNotified(db: Db, taskId: string, now: Date): void {
  db.prepare(
    "INSERT OR IGNORE INTO question_notifications (task_id, notified_at) VALUES (?, ?)",
  ).run(taskId, now.toISOString());
}

/** Human-assignee tasks the human hasn't been pushed about yet — the twin of
 *  listUnnotifiedQuestions above (issue #116). Only a task registered *without*
 *  a human operation counts: an agent's decompose registering it directly. The
 *  registrant is read off the task's own `task_registered` event's actor_id —
 *  tasks carry no registrant column of their own — and the two human-triggered
 *  paths both stamp it `human` there (a WebUI registration and an approve
 *  answer materializing a pending child, both via registerTask's
 *  HUMAN_ACTOR_ID default / explicit arg), so excluding actor_id = 'human'
 *  keeps a human's own operation from pushing back at them (GLOSSARY.md's Quiet
 *  hours: "自分の操作のエコー"). Filtered on `status = 'todo'` like the question
 *  query, so a task the human already settled before the next poll neither
 *  re-pushes nor inflates the digest's "K your tasks" figure — a human task is
 *  never picked up into the slot, so 'todo' is its whole live span. */
export function listUnnotifiedHumanTasks(db: Db): Task[] {
  const rows = db
    .prepare(
      `SELECT t.*, ${taskTierNamesSql("t")} FROM tasks t
       JOIN events e ON e.task_id = t.id AND e.kind = 'task_registered'
       LEFT JOIN human_task_notifications n ON n.task_id = t.id
       WHERE t.assignee = @humanActorId AND t.status = 'todo'
         AND e.actor_id <> @humanActorId AND n.task_id IS NULL
       ORDER BY t.created_at`,
    )
    .all({ humanActorId: HUMAN_ACTOR_ID }) as TaskRow[];
  return rows.map(rowToTask);
}

export function markHumanTaskNotified(db: Db, taskId: string, now: Date): void {
  db.prepare(
    "INSERT OR IGNORE INTO human_task_notifications (task_id, notified_at) VALUES (?, ?)",
  ).run(taskId, now.toISOString());
}

/** Outside quiet hours, push each still-unnotified question individually
 *  (issue #14) — a poll rather than a hook at every registerTask call site,
 *  so every question-creating path (API, MCP escalate, watchdog failure,
 *  quarantine confirmation) is covered without threading push through each
 *  of them. Inside quiet hours, sends only `goesOutInQuietHours` — the rest
 *  stays pending for the morning digest. Absent `push` (not configured), does nothing at all.
 *
 *  Agent-registered human tasks ride the same poll (issue #116): they are
 *  notification targets of equal urgency (both block their parent — GLOSSARY.md's
 *  Quiet hours), and the poll shape is exactly why this is a poll and not a
 *  registerTask hook — a human task can enter through the API, MCP decompose,
 *  or an approve materialization, and none of them needs to know about push. */
export async function pollNotifications(deps: { db: Db; push?: PushClient }, now: () => Date): Promise<void> {
  const { db, push } = deps;
  if (!push) return;
  const quiet = isQuietHours(db, now());
  const subscriptions = listPushSubscriptions(db);
  for (const task of listUnnotifiedQuestions(db).filter((question) => !quiet || goesOutInQuietHours(question))) {
    const payload = buildQuestionPushPayload(task);
    for (const subscription of subscriptions) {
      await sendOrLog(push, subscription, payload);
    }
    // ADR 0404 決定1: 通知済みの印は push を送った後に読む
    db.transaction(() => {
      markQuestionNotified(db, task.id, now());
      if (quiet) appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "question_pushed_in_quiet_hours" }, at: now() });
    })();
  }
  if (quiet) return;
  for (const task of listUnnotifiedHumanTasks(db)) {
    const payload = buildHumanTaskPushPayload(task);
    for (const subscription of subscriptions) {
      await sendOrLog(push, subscription, payload);
    }
    markHumanTaskNotified(db, task.id, now());
  }
}

/** What a push service has to take of one encrypted message is 4096 bytes (RFC 8291 §4). Its header, tag and delimiter leave this much for
 *  the serialized payload. */
const MAX_PAYLOAD_BYTES = 3993;

const fits = (payload: PushPayload) => Buffer.byteLength(JSON.stringify(payload)) <= MAX_PAYLOAD_BYTES;

/** `payload` with its body cut to what a push service takes. The deep link stays: it opens the task, which keeps the whole text. */
function fitToPush(payload: PushPayload): PushPayload {
  if (fits(payload)) return payload;
  const chars = [...payload.body];
  const cut = (length: number) => ({ ...payload, body: `${chars.slice(0, length).join("")}…` });
  let [low, high] = [0, chars.length];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

/** A dead/expired subscription (410/404, or any other push-service failure)
 *  must not abort the whole tick — it would strand every other subscription
 *  and every other still-unnotified question unmarked, retried forever on
 *  the next poll (github.ts/scheduler.ts's own "a failed external call logs
 *  and moves on" shape). */
async function sendOrLog(push: PushClient, subscription: PushSubscription, payload: PushPayload): Promise<void> {
  try {
    await push.send(subscription, fitToPush(payload));
  } catch (err) {
    console.error(`[push] failed to send to ${subscription.endpoint}:`, err);
  }
}

function getDigestCursor(db: Db): number {
  const { last_reported } = db
    .prepare("SELECT last_reported FROM digest_cursor WHERE id = 1")
    .get() as { last_reported: number };
  return last_reported;
}

function countLogEntriesSince(db: Db, lastReported: number): number {
  const placeholders = HUMAN_FACING_KINDS.map(() => "?").join(", ");
  const { count } = db
    .prepare(
      `SELECT COUNT(*) AS count FROM events JOIN tasks ON tasks.id = events.task_id
        WHERE events.id > ? AND events.kind IN (${placeholders}) AND ${SKIM_TASK_SQL}`,
    )
    .get(lastReported, ...HUMAN_FACING_KINDS) as { count: number };
  return count;
}

/** What the morning digest reports (issue #14 / #116) — folded into one push
 *  instead of N individual ones once quiet hours end. Now three counts:
 *  unnotified questions, unnotified agent-registered human tasks (issue #116),
 *  and new log entries — "the notification text doubles as the morning
 *  session's budget estimate" (GLOSSARY.md's Digest). The triage tab badge
 *  (public/index.html) is deliberately NOT grown to match: it counts the
 *  triage surface (questions to answer + unread log to skim), and your-tasks
 *  is a separate list that isn't triaged — the digest reaches wider than the
 *  badge because it estimates everything the morning holds, not just triage. */
export interface MorningDigest {
  questionCount: number;
  yourTaskCount: number;
  logCount: number;
  text: string;
}

export function buildMorningDigest(db: Db): MorningDigest {
  const questionCount = listUnnotifiedQuestions(db).length + countQuestionsSentInQuietHours(db);
  const yourTaskCount = listUnnotifiedHumanTasks(db).length;
  const logCount = countLogEntriesSince(db, getDigestCursor(db));
  return {
    questionCount,
    yourTaskCount,
    logCount,
    text: `${questionCount} questions · ${yourTaskCount} your tasks · ${logCount} new log entries`,
  };
}

/** Marks every currently-pending question and human task notified and advances
 *  the digest cursor to "now" (issue #14 / #116) — the digest's one push stands
 *  in for all of them, so none of it is reported again by a later individual
 *  poll or digest. Kept symmetric with the two poll loops: every count the
 *  digest folded in gets its notified-mark, or the next poll would re-push it. */
export function recordDigestSent(db: Db, now: Date): void {
  for (const task of listUnnotifiedQuestions(db)) markQuestionNotified(db, task.id, now);
  for (const task of listUnnotifiedHumanTasks(db)) markHumanTaskNotified(db, task.id, now);
  const { id: lastEventId } = (db.prepare("SELECT MAX(id) AS id FROM events").get() as {
    id: number | null;
  }) ?? { id: null };
  db.prepare("UPDATE digest_cursor SET last_reported = ? WHERE id = 1").run(lastEventId ?? 0);
}

/** Fires the one summary push a quiet-hours-end transition folds everything
 *  into (issue #14) — a no-op if nothing accumulated (a quiet morning stays
 *  quiet, no empty "0 questions, 0 log entries" push). */
async function fireMorningDigest(db: Db, push: PushClient, now: () => Date): Promise<void> {
  const digest = buildMorningDigest(db);
  if (digest.questionCount === 0 && digest.yourTaskCount === 0 && digest.logCount === 0) return;
  const payload: PushPayload = { title: "Good morning", body: digest.text, url: "/" };
  for (const subscription of listPushSubscriptions(db)) await sendOrLog(push, subscription, payload);
  recordDigestSent(db, now());
}

export interface NotificationTick {
  run(): Promise<void>;
}

/** The quiet-hours-aware notification poll (issue #14): tracks whether the
 *  previous tick was inside quiet hours so the instant they end is
 *  detectable — that one transition gets a single morning digest instead of
 *  an individual push per question. Any other tick just runs the ordinary
 *  per-question poll, which knows what quiet hours hold back and also catches
 *  anything the digest transition itself didn't (a question registered between ticks). */
export function createNotificationTick(db: Db, push: PushClient | undefined, now: () => Date): NotificationTick {
  let wasQuietHours = isQuietHours(db, now());
  // guards against two ticks overlapping (scheduler.ts's own `inFlight` shape)
  // — a slow tick (many subscriptions/questions) must not race the next timer
  // fire into double-sending or double-observing the quiet-hours transition
  let inFlight = false;
  return {
    async run(): Promise<void> {
      if (inFlight) return;
      inFlight = true;
      try {
        const nowQuiet = isQuietHours(db, now());
        if (push && wasQuietHours && !nowQuiet) {
          await fireMorningDigest(db, push, now);
        } else {
          await pollNotifications({ db, push }, now);
        }
        wasQuietHours = nowQuiet;
      } finally {
        inFlight = false;
      }
    },
  };
}

export interface VapidConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/** Real implementation: encrypts and delivers through whichever push service
 *  the subscription's endpoint belongs to (issue #14) — no tidepool-side
 *  server to run, `web-push` speaks the protocol directly. */
export class WebPushClient implements PushClient {
  constructor(vapid: VapidConfig) {
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  }

  async send(subscription: PushSubscription, payload: PushPayload): Promise<void> {
    await webpush.sendNotification(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      },
      JSON.stringify(payload),
    );
  }
}
