import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { createApp } from './app.js';
import { openTunnel } from './tunnel.js';

// Without PORT, take 3000 or the next free one, since other programs like 3000 too.
const fixedPort = Number(process.env.PORT) || null;
let port = fixedPort ?? 3000;
const localOnly = process.argv.includes('--local');
const openBrowser = process.argv.includes('--open');
const app = createApp();

// With --background there's no window to read, so the addresses go in a file.
const addressFile = process.argv.includes('--background') ? new URL('../address.txt', import.meta.url) : null;
function saveAddress(text) {
  if (addressFile) writeFileSync(addressFile, text);
}
if (addressFile) process.on('exit', () => rmSync(addressFile, { force: true }));

app.http.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && !fixedPort && port < 3020) return app.http.listen(++port, '127.0.0.1');
  console.error(
    err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use. Set PORT to a different number.`
      : err,
  );
  process.exit(1);
});

// SIGHUP means the terminal window was closed.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));

function openInBrowser(url) {
  const [cmd, ...args] = { win32: ['cmd', '/c', 'start', '', url], darwin: ['open', url] }[process.platform] ?? ['xdg-open', url];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

// Only this machine can connect directly; friends come in through the tunnel.
app.http.on('listening', async () => {
  const home = `http://localhost:${port}`;
  console.log(`\n  SoundCloud Jam is running\n\n  You (the host):  ${home}`);
  if (openBrowser) openInBrowser(home);
  if (localOnly) return console.log('  Friends:         off (started with --local)\n');
  try {
    app.setLink('opening');
    console.log('  Friends:         opening a public address, up to a minute...');
    const tunnel = await openTunnel(port, {
      onExit: () => {
        app.setLink('off');
        saveAddress('The public address stopped working. Start the jam again to get a new one.\n');
        console.log('\n  The public address stopped working. Restart with "npm start" to get a new one.');
      },
    });
    app.setLink('ready', tunnel.url);
    console.log(`  Friends:         ${tunnel.url}${tunnel.live ? '' : '  (give it a minute before sharing)'}`);
    const hostLink = `${tunnel.url}/#host=${app.hostToken}`;
    console.log(`\n  To host from another device, open this there. Don't share it:\n  ${hostLink}`);
    saveAddress(`Friends: ${tunnel.url}\nHost (private): ${hostLink}\nLocal: ${home}\nReady: ${tunnel.live}\n`);
    console.log(`\n  Keep this window open and this computer awake. Press Ctrl+C to stop.\n`);
  } catch (err) {
    app.setLink('off');
    saveAddress(`Failed: ${err.message}\n`);
    console.log(`  Friends:         couldn't open a public address (${err.message})`);
    console.log('\n  The jam still works on this computer. Run "npm start" again to retry.\n');
  }
});
app.http.listen(port, '127.0.0.1');
