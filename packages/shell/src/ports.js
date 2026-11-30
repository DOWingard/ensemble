import net from 'node:net';

/** A TCP port that is free on 127.0.0.1 right now (the system picks it). */
export const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = /** @type {import('node:net').AddressInfo} */ (srv.address());
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
