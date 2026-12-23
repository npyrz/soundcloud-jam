import { createApp } from './app.js';
import { openTunnel } from './tunnel.js';

const port = Number(process.env.PORT) || 3000;
const localOnly = process.argv.includes('--local');
const app = createApp();

app.http.on('error', (err) => {
  console.error(
    err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use. Is another jam server running? You can also set PORT to a different number.`
      : err,
  );
  process.exit(1);
});

// SIGHUP means the terminal window was closed.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));

// Only this machine can connect directly; friends come in through the tunnel.
app.http.listen(port, '127.0.0.1', async () => {
  console.log(`\n  SoundCloud Jam is running\n\n  Open this to start a jam:  http://localhost:${port}`);
  if (localOnly) return console.log('  Public link:               off (started with --local)\n');
  try {
    console.log('  Public link:               opening, this can take up to a minute...');
    const tunnel = await openTunnel(port, {
      onExit: () => {
        app.setPublicUrl(null);
        console.log('\n  The public link stopped working. Restart with "npm start" to get a new one.');
      },
    });
    app.setPublicUrl(tunnel.url);
    console.log(`  Public link:               ${tunnel.live ? 'ready' : 'open, but give it a minute before sharing'}`);
    console.log('\n  To bring friends in, press "Copy invite link" inside the jam.');
    console.log(`  Keep this window open and your laptop awake. Press Ctrl+C to stop.\n`);
  } catch (err) {
    console.log(`  Public link:               failed (${err.message})`);
    console.log('\n  The jam still works on this laptop. Run "npm start" again to retry.\n');
  }
});
