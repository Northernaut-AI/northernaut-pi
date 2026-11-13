import { existsSync } from "node:fs";

/** A skip reason where `/proc/self` does not exist (Windows, macOS): a link to it cannot be made or resolved there, so the gate cannot tell where it leads (#109). */
export const noProcFs = !existsSync("/proc/self") && "no /proc on this OS: Linux CI covers it";
