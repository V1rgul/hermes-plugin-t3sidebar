import { register } from 'node:module';
// Match the browser smoke's time zone because synthetic limits and chart day boundaries use local time.
process.env.TZ = 'Europe/Paris';
register('./sdk-loader.mjs', import.meta.url);
