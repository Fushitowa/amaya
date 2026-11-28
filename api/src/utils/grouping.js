// Group rows by a numeric id column in one pass: Map<id, rows[]>, each list in the rows' order.
// Lets a caller hand every parent only its own child rows in O(1) instead of filtering all rows
// once per parent (O(parents x rows)).
export function groupRowsByKey(rows, keyField) {
  const grouped = new Map();
  for (const row of rows) {
    const key = Number(row[keyField]);
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(row);
  }
  return grouped;
}
