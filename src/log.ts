// Standard output carries the MCP protocol, so every log line goes to standard error.

function writeLine(fields: Record<string, string | number>): void {
  console.error(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

/** One line per tool call. Never add names, purposes or amounts. */
export function logCall(tool: string, staffId: string, code: string, durationMs: number): void {
  writeLine({ tool, staff_id: staffId, code, duration_ms: Math.round(durationMs) });
}

/** A startup failure, or the cause of an INTERNAL_ERROR that the client does not see. */
export function logError(error: string): void {
  writeLine({ error });
}
