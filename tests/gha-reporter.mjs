import path from "node:path";
import process from "node:process";

function escapeProperty(val) {
  return String(val ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

function escapeData(val) {
  return String(val ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function formatError(err) {
  if (!err) return "Test failed";
  const cause = err.cause || err;
  const parts = [];
  const msg = cause?.message || err.message || String(cause);
  if (msg) parts.push(msg);
  if (cause?.code && !msg.includes(String(cause.code))) {
    parts.push(`code=${cause.code}`);
  }
  if (cause?.actual !== undefined || cause?.expected !== undefined) {
    try {
      parts.push(
        `actual=${JSON.stringify(cause.actual)} expected=${JSON.stringify(cause.expected)}`,
      );
    } catch {
      // ignore unserializable values
    }
  }
  const stack =
    typeof cause?.stack === "string"
      ? cause.stack
      : typeof err?.stack === "string"
        ? err.stack
        : "";
  if (stack) {
    const stackLines = stack
      .split(/\r?\n/)
      .slice(0, 6)
      .map((l) => l.trim())
      .join(" | ");
    parts.push(stackLines);
  }
  return parts.join(" — ").slice(0, 1400);
}

export default async function* ghaReporter(source) {
  for await (const event of source) {
    if (event.type !== "test:fail") continue;
    const data = event.data || {};
    const err = data.details?.error;
    if (err?.failureType === "subtestsFailed") continue;
    const rawFile = data.file
      ? path.relative(process.cwd(), data.file).replace(/\\/g, "/")
      : "";
    const line = Number.isInteger(data.line) && data.line > 0 ? data.line : null;
    const props = [];
    if (rawFile) props.push(`file=${escapeProperty(rawFile)}`);
    if (line) props.push(`line=${line}`);
    props.push(`title=${escapeProperty(data.name || "Test failure")}`);
    const message = formatError(err);
    yield `::error ${props.join(",")}::${escapeData(message)}\n`;
  }
}
