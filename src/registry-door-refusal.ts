// A leaf with no runtime imports: the modules that define the error classes mark them here without an import cycle.
import type { DeletionBlockedReason } from "./registry-write.js";
import type { LandingEndingTask, LiveCheckoutSignal } from "./wire-contract.js";

/** GLOSSARY.md「registry の扉の拒否」: what the human does next (ADR 0538 決定2). */
export type RegistryDoorRefusalKind =
  | "correctable" // 直せば通る
  | "notFound" // 対象が無い
  | "confirmationRequired" // 確認が要る
  | "blocked" // 塞がっている
  | "declarationChanged" // 宣言が変わった
  | "notConfirmable" // 確認でも通らない
  | "boardNotConfigured" // 盤面の未設定
  | "registryUnreadable" // registry が読めない
  | "savedWithStepLeft"; // 保存は済み、後の手順が残った

/** ADR 0538 決定1: an error class says its kind once, as `static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind`. A subclass
 *  inherits it, or names its own. It is not the failure family (ADR 0522), which says who owns what broke. */
export const REGISTRY_DOOR_REFUSAL: unique symbol = Symbol("registry door refusal");

/** ADR 0538 決定3: what the human is asked to confirm. */
export type Confirmation =
  | { of: "dangerousValues"; reasons: string[] }
  | { of: "checkoutInUse"; reasons: LiveCheckoutSignal[]; cloneLanding: string | null; settingsWarning?: string }
  | { of: "deletion"; landingEnds?: LandingEndingTask[] };

/** What a class of the kind `confirmationRequired` carries. */
export interface AsksConfirmation {
  readonly confirmation: Confirmation;
}

type RegistryDoorRefusal = { message: string } & (
  | ({ kind: "confirmationRequired" } & AsksConfirmation)
  | { kind: "blocked"; reasons?: DeletionBlockedReason[] }
  | { kind: Exclude<RegistryDoorRefusalKind, "confirmationRequired" | "blocked"> }
);

/** The refusal `err` names itself as, with what its kind carries; undefined for a failure that names none. */
export function registryDoorRefusalOf(err: unknown): RegistryDoorRefusal | undefined {
  if (!(err instanceof Error)) return undefined;
  const kind = (err.constructor as { [REGISTRY_DOOR_REFUSAL]?: RegistryDoorRefusalKind })[REGISTRY_DOOR_REFUSAL];
  if (kind === undefined) return undefined;
  const { message, confirmation, reasons } = err as Error & { confirmation?: Confirmation; reasons?: unknown };
  return { kind, message, confirmation, reasons } as RegistryDoorRefusal;
}
