/** Read the object, array, or null returned in the Flight root's action slot. */
export function readProjectActionFlight(body: string) {
  const lines = body.split('\n');
  const rootLine = lines.find((line) => line.startsWith('0:{'));
  if (!rootLine) throw new Error('Missing Flight root record');

  const { a } = JSON.parse(rootLine.slice(2));
  if (typeof a !== 'string' || !/^\$@[0-9a-f]+$/.test(a)) {
    throw new Error('Missing Flight action result reference');
  }

  const prefix = a.slice(2) + ':';
  const resultRecords = lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  if (resultRecords.some((record) => record.startsWith('E'))) {
    throw new Error('Flight action returned an error record');
  }

  // Development may emit timing and debug rows with the same ID as the result.
  const serialized = resultRecords.find((record) => record === 'null' || record.startsWith('{') || record.startsWith('['));
  if (!serialized) throw new Error('Missing Flight action JSON result');

  return { serialized, result: JSON.parse(serialized) };
}
