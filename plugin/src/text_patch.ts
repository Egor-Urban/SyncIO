// ./plugin/src/text_patch.ts

import { diffArrays } from "diff";
import { as_record, is_list, is_natural } from "./validation";



export interface LineEdit {
  at: number;
  remove: number;
  insert: string[];
}


export function make_patch(base: string, result: string): LineEdit[] {
  const base_lines = base.split("\n");
  const result_lines = result.split("\n");
  const changes = diffArrays(base_lines, result_lines, { timeout: 250 });
  if (!changes) {
    return [{ at: 0, remove: base_lines.length, insert: result_lines }];
  }

  const edits: LineEdit[] = [];
  let position = 0;
  for (const change of changes) {
    if (change.removed) {
      edits.push({ at: position, remove: change.value.length, insert: [] });
      position += change.value.length;
    } else if (change.added) {
      const previous = edits[edits.length - 1];
      if (previous && previous.at + previous.remove === position) {
        previous.insert = previous.insert.concat(change.value);
      } else {
        edits.push({ at: position, remove: 0, insert: change.value });
      }
    } else {
      position += change.value.length;
    }
  }

  if (edits.length > 10000) {
    return [{ at: 0, remove: base_lines.length, insert: result_lines }];
  }

  return edits;
}


export function apply_patch(base: string, edits: unknown): string {
  if (!is_list(edits) || edits.length > 10000) {
    throw new Error("Invalid patch");
  }
  const lines = base.split("\n");
  const result: string[] = [];
  let position = 0;
  let size = 0;
  const append = (line: string) => {
    size += line.length + 1;
    if (size > 8 * 1024 * 1024) {
      throw new Error("Patch result is too large");
    }
    result.push(line);
  };
  for (const value of edits) {
    const edit = as_record(value);
    if (!is_natural(edit?.at) || !is_natural(edit.remove) || edit.at < position || edit.at + edit.remove > lines.length ||
      !is_list(edit.insert) || !edit.insert.every((line) => typeof line === "string")) {
      throw new Error("Invalid patch");
    }
    while (position < edit.at) {
      append(lines[position++]);
    }
    for (const line of edit.insert) {
      append(line);
    }
    position = edit.at + edit.remove;
  }
  while (position < lines.length) {
    append(lines[position++]);
  }

  return result.join("\n");
}


export function merge_result(base: string, local: string, remote: string, local_wins: boolean): { text: string; conflict: boolean } {
  const local_edits = make_patch(base, local);
  const remote_edits = make_patch(base, remote);
  const groups: { edits: LineEdit[]; start: number; end: number }[] = [];
  const all = [...local_edits, ...remote_edits];
  all.sort((left, right) => left.at - right.at);
  for (const item of all) {
    const group = groups[groups.length - 1];
    const overlaps = group && (item.at < group.end || item.at === group.start);
    if (group && overlaps) {
      group.edits.push(item);
      group.end = Math.max(group.end, item.at + item.remove);
    } else {
      groups.push({ edits: [item], start: item.at, end: item.at + item.remove });
    }
  }

  const selected: LineEdit[] = [];
  let conflict = false;
  for (const group of groups) {
    const has_local = group.edits.some((edit) => local_edits.includes(edit));
    const has_remote = group.edits.some((edit) => remote_edits.includes(edit));
    if (has_local && has_remote) {
      const local = group.edits.filter((edit) => local_edits.includes(edit));
      const remote = group.edits.filter((edit) => remote_edits.includes(edit));
      conflict ||= JSON.stringify(local) !== JSON.stringify(remote);
    }
    for (const edit of group.edits) {
      if (!has_local || !has_remote || local_edits.includes(edit) === local_wins) {
        selected.push(edit);
      }
    }
  }
  selected.sort((left, right) => left.at - right.at);

  return { text: apply_patch(base, selected), conflict };
}


export function merge_text(base: string, local: string, remote: string, local_wins: boolean): string {
  return merge_result(base, local, remote, local_wins).text;
}
