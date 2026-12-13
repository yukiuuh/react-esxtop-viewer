export const decodeCsvHeaderField = (field: string): string => {
  const opening = field.indexOf('"');
  let unwrapped = field;
  if (opening < 0) {
    unwrapped = field.trim();
  } else {
    const end = field.indexOf('"', opening + 1);
    unwrapped = end < 0 ? field.slice(opening + 1).trimEnd() : field.slice(opening + 1, end);
  }

  // A literal percent in labels like "% Ready" would make decodeURI throw.
  // As before, a single bad escape leaves the entire field undecoded.
  if (!unwrapped.includes("%") || /%(?![0-9a-fA-F]{2})/.test(unwrapped)) return unwrapped;

  try {
    return decodeURI(unwrapped);
  } catch {
    return unwrapped;
  }
};

export const parseCsvHeaderLine = (headerLine: string): string[] => {
  if (!headerLine) {
    throw new Error("Empty CSV file");
  }

  // Most esxtop headers have literal percent signs but no URI escapes.
  // Slice simple names directly, without first allocating every quoted cell.
  const hasEscapes = /%[0-9a-fA-F]{2}/.test(headerLine);
  const fields: string[] = [];
  for (let start = 0; start < headerLine.length; ) {
    const comma = headerLine.indexOf(",", start);
    const end = comma === -1 ? headerLine.length : comma;
    const simple =
      !hasEscapes &&
      headerLine[start] === '"' &&
      headerLine[end - 1] === '"' &&
      headerLine.indexOf('"', start + 1) === end - 1;
    const field = simple
      ? headerLine.slice(start + 1, end - 1)
      : decodeCsvHeaderField(headerLine.slice(start, end));
    if (field) fields.push(field);
    start = end + 1;
  }
  return fields;
};

// A single row can contain both bare and quoted values. The caller has
// already found the cell boundaries in the comma-delimited esxtop row.
export const readCsvCell = (text: string, start = 0, end = text.length): string =>
  end - start >= 2 && text[start] === '"' && text[end - 1] === '"'
    ? text.slice(start + 1, end - 1)
    : text.slice(start, end);

export const parseCsvDataLine = (line: string): string[] =>
  line
    .replace(/\r$/, "")
    .split(",")
    .map((value) => readCsvCell(value));
