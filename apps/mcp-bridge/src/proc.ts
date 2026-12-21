import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

let bootId: string | undefined;

function getBootId(): string {
  if (bootId === undefined) {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
      throw new Error("Invalid Linux boot_id");
    }
    bootId = id;
  }
  return bootId;
}

export function parseProcStat(raw: string, boot: string) {
  // comm は改行や ')' を含み得る。最後の ')' の後で第3フィールド state から数える。
  const end = raw.lastIndexOf(")");
  const prefix = /^(\d+) \(/.exec(raw);
  const fields = raw
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const pid = Number(prefix?.[1]);
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const ticks = fields[19];
  if (
    !prefix ||
    end < prefix[0].length ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    !Number.isSafeInteger(ppid) ||
    ppid < 0 ||
    !Number.isSafeInteger(pgid) ||
    pgid < 0 ||
    !ticks ||
    !/^\d+$/.test(ticks)
  ) {
    throw new Error("Invalid /proc stat");
  }
  return { pid, ppid, pgid, startTime: `linux:${boot}:${ticks}` };
}

export function readProcStatSync(pid: number) {
  return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"), getBootId());
}

export async function readProcStat(pid: number) {
  const boot = getBootId();
  return parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"), boot);
}
