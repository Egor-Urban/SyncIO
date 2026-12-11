// ./plugin/src/text_patch.ts

import { diffArrays } from "diff";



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

  return edits;
}


export function apply_patch(base: string, edits: LineEdit[]): string {
  let lines = base.split("\n");
  let end = lines.length + 1;
  for (const edit of [...edits].reverse()) {
    if (!Number.isInteger(edit.at) || !Number.isInteger(edit.remove) || edit.at < 0 || edit.remove < 0 || edit.at + edit.remove > lines.length || edit.at + edit.remove > end || !Array.isArray(edit.insert)) {
      throw new Error("Invalid patch");
    }

    lines = lines.slice(0, edit.at).concat(edit.insert, lines.slice(edit.at + edit.remove));
    end = edit.at;
  }

  return lines.join("\n");
}


export function merge_text(base: string, local: string, remote: string, local_wins: boolean): string {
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
  for (const group of groups) {
    const has_local = group.edits.some((edit) => local_edits.includes(edit));
    const has_remote = group.edits.some((edit) => remote_edits.includes(edit));
    for (const edit of group.edits) {
      if (!has_local || !has_remote || local_edits.includes(edit) === local_wins) {
        selected.push(edit);
      }
    }
  }
  selected.sort((left, right) => left.at - right.at);

  return apply_patch(base, selected);
}
