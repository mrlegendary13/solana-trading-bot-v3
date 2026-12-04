/** Trading and recording must not share a file. The date is UTC. */
export function logFileName(recordMode: boolean, day: string): string {
  return recordMode ? `record-${day}.log` : `${day}.log`;
}
