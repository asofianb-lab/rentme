// Endereço da RentMe no servidor (Railway). Defina RENTME_URL antes de "npx cap sync", por exemplo:
//   RENTME_URL=https://a-sua-app.up.railway.app npx cap sync
const url = process.env.RENTME_URL || '';
if (!/^https:\/\//.test(url)) throw new Error('Defina RENTME_URL com o endereço https da sua RentMe (ver mobile/README.md).');
module.exports = {
  appId: 'pt.rentme.app',
  appName: 'RentMe',
  webDir: 'www',
  server: { url, cleartext: false, allowNavigation: [new URL(url).hostname] },
  android: { allowMixedContent: false },
  ios: { contentInset: 'always' }
};
