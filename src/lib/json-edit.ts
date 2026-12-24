const TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

interface Item {
  /** The member's name, in an object. */
  key?: string;
  start: number;
  end: number;
  valueStart: number;
}

/**
 * Adds `value` to the array at `keys` in a JSON object, creating the array and
 * the objects around it when they are missing. Only inserts text: parsing and
 * printing the whole file would change numbers, key order, and formatting that
 * belong to the user. `json` must be valid, with nothing but an object or an
 * array at each of `keys`.
 */
export function appendToArray(json: string, keys: string[], value: string): string {
  let open = json.indexOf("{");
  for (const [depth, key] of keys.entries()) {
    // JSON.parse uses the last of several members with the same name.
    const member = itemsOf(json, open).findLast((item) => item.key === key);
    if (!member) {
      const missing = keys.slice(depth + 1).reduceRight<unknown>((v, k) => ({ [k]: v }), [value]);
      return insertItem(json, open, depth + 1, missing, key);
    }
    open = member.valueStart;
  }
  return insertItem(json, open, keys.length + 1, value);
}

/** The items directly inside the object or array that opens at `open`. */
function itemsOf(json: string, open: number): Item[] {
  const items: Item[] = [];
  let depth = 0;
  let item: Item | undefined;
  let afterColon = false;
  for (const match of json.slice(open).matchAll(TOKEN)) {
    const token = match[0];
    const start = open + match.index;
    if (token === "}" || token === "]") depth--;
    if (depth === 0 && start !== open) break;
    if (depth === 1 && token === ",") {
      item = undefined;
    } else if (depth === 1 && token === ":" && item) {
      item.key = JSON.parse(json.slice(item.start, item.end)) as string;
      afterColon = true;
    } else if (start !== open) {
      if (!item) {
        item = { start, end: start, valueStart: start };
        items.push(item);
      } else if (afterColon) {
        item.valueStart = start;
      }
      afterColon = false;
      item.end = start + token.length;
    }
    if (token === "{" || token === "[") depth++;
  }
  return items;
}

/** Inserts an item after the last one, laid out like it. `depth` is how many containers it is in. */
function insertItem(
  json: string,
  open: number,
  depth: number,
  value: unknown,
  key?: string,
): string {
  const name = key === undefined ? "" : `${JSON.stringify(key)}: `;
  const last = itemsOf(json, open).at(-1);
  if (!last && depth === 1) {
    const text = JSON.stringify(value, null, 2).replaceAll("\n", "\n  ");
    return `${json.slice(0, open + 1)}\n  ${name}${text}\n${json.slice(open + 1).trimStart()}`;
  }
  if (!last) {
    return `${json.slice(0, open + 1)}${name}${JSON.stringify(value)}${json.slice(open + 1)}`;
  }
  const gap = /\s*$/.exec(json.slice(0, last.start))?.[0] || " ";
  const indentation = gap.includes("\n") ? gap.slice(gap.lastIndexOf("\n") + 1) : "";
  const text = JSON.stringify(value, null, indentation.slice(0, indentation.length / depth));
  const item = `${name}${text.replaceAll("\n", `\n${indentation}`)}`;
  return `${json.slice(0, last.end)},${gap}${item}${json.slice(last.end)}`;
}
