// Endereço da Rentcase no servidor (Railway). Defina RENTCASE_URL antes de "npx cap sync", por exemplo:
//   RENTCASE_URL=https://a-sua-app.up.railway.app npx cap sync
const url = process.env.RENTCASE_URL || '';
if (!/^https:\/\//.test(url)) throw new Error('Defina RENTCASE_URL com o endereço https da sua Rentcase (ver mobile/README.md).');
module.exports = {
  appId: 'pt.rentcase.app',
  appName: 'Rentcase',
  webDir: 'www',
  server: { url, cleartext: false, allowNavigation: [new URL(url).hostname] },
  android: { allowMixedContent: false },
  ios: { contentInset: 'always' }
};
