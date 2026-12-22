// The proxy's errors while its upstream refused connections, one every few seconds, at the port the
// proxy connected to.
export const refusedUpstream = (from: number, to: number, port = 8080): string =>
  Array.from({ length: Math.floor((to - from) / 3) + 1 }, (_, i) => {
    const second = String(from + i * 3).padStart(2, '0');
    return `2026/12/03 10:15:${second} [error] 811#811: *${48211 + i} connect() failed (111: Connection refused) while connecting to upstream, client: 198.51.100.${23 + (i % 9)}, server: api.example.test, request: "GET /v1/orders HTTP/1.1", upstream: "http://127.0.0.1:${port}/v1/orders", host: "api.example.test"`;
  }).join('\n');

export const FREE_MEMORY = [
  '               total        used        free      shared  buff/cache   available',
  'Mem:            7951        2310        3904          12        1737        5641',
  'Swap:              0           0           0',
  '',
].join('\n');
