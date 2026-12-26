/**
 * One text read both ways: by the parser, which gives the tree and the
 * nesting depth, and by the formatter's own line rules.
 */
import type { Document } from "../ast.ts";
import { parse } from "../parser.ts";
import {
  joinLines,
  logicalIndexOfLines,
  splitLines,
  type LogicalLine,
  type PhysicalLine,
} from "./lines.ts";

export interface Reading {
  text: string;
  document: Document;
  lines: PhysicalLine[];
  logical: LogicalLine[];
  /** For every physical line, the index in `logical` of its statement. */
  logicalOfLine: number[];
}

export function readText(text: string, templates: boolean): Reading {
  const lines = splitLines(text);
  const logical = joinLines(lines);
  return {
    text,
    document: parse(text, { templates }),
    lines,
    logical,
    logicalOfLine: logicalIndexOfLines(logical, lines.length),
  };
}

/**
 * The first physical line that the parser and the line rules disagree on:
 * one takes it as the start of a statement, the other as joined to the line
 * before. Returns -1 when they agree everywhere.
 */
export function firstJoinDisagreement(reading: Reading): number {
  const { document, lines, logical, logicalOfLine } = reading;
  if (document.lines.length !== lines.length) return 0;
  for (let index = 0; index < lines.length; index++) {
    const joined = logical[logicalOfLine[index]!]!.first !== index;
    const parserJoined = document.lines[index]!.kind === "continuation";
    if (joined !== parserJoined) return index;
  }
  return -1;
}
