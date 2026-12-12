/**
 * A minimal protobuf wire-format walker for the graph scanners (TensorFlow SavedModel, ONNX). It knows no schema: it
 * lists the fields of one message as (number, wire type, byte range) and the caller decides which to descend into.
 * Large fields such as tensor bytes are skipped by moving the position, never read. Every field read counts against a
 * budget, and a length that runs past its parent is malformed, so hostile input cannot loop or allocate without bound.
 */
import { Reader, ScanError } from "./reader.js";

export interface ProtoField {
  field: number;
  wire: 0 | 1 | 2 | 5;
  /** For wire type 2: where the payload starts and ends. For the others: the value's own bytes. */
  start: number;
  end: number;
  /** For wire type 0: the value (exact up to 2^53). */
  value: number;
}
export interface ProtoBudget { fields: number }

function varint(reader: Reader, end: number): number {
  let result = 0;
  let scale = 1;
  for (let index = 0; index < 10; index++) {
    if (reader.position >= end) throw new ScanError("truncated", "a protobuf number runs past the end of its message", reader.position);
    const byte = reader.byte();
    result += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return result;
    scale *= 128;
  }
  throw new ScanError("malformed", "a protobuf number is longer than ten bytes", reader.position);
}

/** The fields of the message in [start, end), in order. */
export function* protoFields(reader: Reader, start: number, end: number, budget: ProtoBudget): Generator<ProtoField> {
  let at = start;
  while (at < end) {
    if (--budget.fields < 0) throw new ScanError("limit", "the protobuf has more fields than the scan limit", at);
    reader.position = at;
    const key = varint(reader, end);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field < 1) throw new ScanError("malformed", "a protobuf field number is zero", at);
    let valueStart = reader.position;
    let valueEnd: number;
    let value = 0;
    if (wire === 0) { value = varint(reader, end); valueEnd = reader.position; }
    else if (wire === 1) valueEnd = valueStart + 8;
    else if (wire === 5) valueEnd = valueStart + 4;
    else if (wire === 2) { const length = varint(reader, end); valueStart = reader.position; valueEnd = valueStart + length; }
    else throw new ScanError("malformed", `protobuf wire type ${wire} is not used by model files`, at);
    if (valueEnd > end) throw new ScanError("truncated", "a protobuf field runs past the end of its message", at);
    yield { field, wire, start: valueStart, end: valueEnd, value };
    at = valueEnd;
  }
}

/** A string field's text, cut at `max` bytes. */
export function protoString(reader: Reader, item: ProtoField, max = 4096): string {
  reader.position = item.start;
  return reader.take(Math.min(item.end - item.start, max)).toString("utf8");
}
