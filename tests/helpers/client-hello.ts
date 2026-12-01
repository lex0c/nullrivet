import { createServer } from 'node:net';
import { connect } from 'node:tls';

// The first TLS record a client sends for a server name, as Bun's own TLS client writes it.
export const captureClientHello = (servername: string): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let bytes = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length >= 5 && bytes.length >= 5 + bytes.readUInt16BE(3)) {
          socket.destroy();
          server.close();
          resolve(new Uint8Array(bytes.subarray(0, 5 + bytes.readUInt16BE(3))));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') return reject(new Error('no port'));
      connect({ host: '127.0.0.1', port: address.port, servername }).on('error', () => {});
    });
  });

// The random value of a ServerHello that is a HelloRetryRequest.
export const RETRY_RANDOM = Buffer.from(
  'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c',
  'hex',
);

// A target's first TLS record: a ServerHello, a HelloRetryRequest with RETRY_RANDOM.
export const serverHelloRecord = (random: Buffer = Buffer.alloc(32, 7)): Buffer => {
  const body = Buffer.concat([Buffer.from([3, 3]), random, Buffer.from([0, 0x13, 0x01, 0, 0, 0])]);
  const message = Buffer.concat([Buffer.from([2, 0, 0, body.length]), body]);
  return Buffer.concat([Buffer.from([22, 3, 3, 0, message.length]), message]);
};
