/** 盤面の sandbox に掛ける seccomp の filter(ADR 0556 決定2: 例外は unix socket だけ)。sandbox-runtime は unix socket を許すと自分の filter を丸ごと
 *  外し、VM の socket(AF_VSOCK)も開く。vsock は network namespace が囲わないので、sandbox の中から host の vsock の listener に届いた(#5843 の実測)。 */

/** classic BPF の命令。1つ8 byte の little endian: code(u16)・jt(u8)・jf(u8)・k(u32)。jt / jf は飛ばす命令の数。 */
const LOAD = 0x20; // BPF_LD | BPF_W | BPF_ABS
const JUMP_EQ = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
const JUMP_GE = 0x35; // BPF_JMP | BPF_JGE | BPF_K
const RETURN = 0x06; // BPF_RET | BPF_K

/** `struct seccomp_data` の中の位置。arg0 は下位32 bit —— kernel は family を int で読む。 */
const AT = { nr: 0, arch: 4, arg0: 16 };
const ALLOW = 0x7fff0000;
const KILL = 0x80000000; // SECCOMP_RET_KILL_PROCESS
const errno = (number: number) => 0x00050000 | number;
const ENOSYS = 38;
const EAFNOSUPPORT = 97;

/** `arch` は AUDIT_ARCH_*、`socket` は socket(2) の番号。io_uring の3つの番号はどの arch でも同じ。 */
const ARCHITECTURES: Partial<Record<NodeJS.Architecture, { arch: number; socket: number }>> = {
  arm64: { arch: 0xc00000b7, socket: 198 },
  x64: { arch: 0xc000003e, socket: 41 },
};
const IO_URING = { first: 425, last: 427 };
/** x86_64 の kernel が x32 の呼び出しに立てる bit。arm64 の番号はここまで届かない。 */
const X32_BIT = 0x40000000;
/** AF_UNIX・AF_INET・AF_INET6・AF_NETLINK。後の3つは network namespace が囲う。 */
const FAMILIES = [1, 2, 10, 16];

/** `architecture` の host で、`FAMILIES` のほかの socket を作れなくする filter。socket(2) を通らない道も閉じる: io_uring(`IORING_OP_SOCKET`)は無いと
 *  答え、別の ABI(32 bit と x32)の呼び出しは process ごと殺す。番号を知らない arch では投げる —— filter 無しで作らない。 */
export function socketFilter(architecture: NodeJS.Architecture): Buffer {
  const host = ARCHITECTURES[architecture];
  if (!host) throw new Error(`the board sandbox has no socket filter for ${architecture}`);
  const program: Array<[code: number, jt: number, jf: number, k: number]> = [
    [LOAD, 0, 0, AT.arch],
    [JUMP_EQ, 1, 0, host.arch],
    [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, AT.nr],
    [JUMP_GE, 0, 1, X32_BIT],
    [RETURN, 0, 0, KILL],
    [JUMP_GE, 0, 2, IO_URING.first],
    [JUMP_GE, 1, 0, IO_URING.last + 1],
    [RETURN, 0, 0, errno(ENOSYS)],
    [JUMP_EQ, 1, 0, host.socket],
    [RETURN, 0, 0, ALLOW],
    [LOAD, 0, 0, AT.arg0],
    ...FAMILIES.map((family, i): [number, number, number, number] => [JUMP_EQ, FAMILIES.length - i, 0, family]),
    [RETURN, 0, 0, errno(EAFNOSUPPORT)],
    [RETURN, 0, 0, ALLOW],
  ];
  const filter = Buffer.alloc(program.length * 8);
  program.forEach(([code, jt, jf, k], i) => {
    filter.writeUInt16LE(code, i * 8);
    filter.writeUInt8(jt, i * 8 + 2);
    filter.writeUInt8(jf, i * 8 + 3);
    filter.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  return filter;
}
