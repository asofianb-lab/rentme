# Rentcase: app Android e iOS

As apps são "cascas" nativas (Capacitor) que abrem a Rentcase do servidor. Por isso **qualquer melhoria na Rentcase aparece logo nas apps**, sem as voltar a instalar, e os dados são os mesmos da versão web.

## Android (APK) — sem instalar nada
1. No GitHub: repositório → **Actions** → **Android (APK)** → **Run workflow**.
2. Em `app_url` escreva o endereço da sua Rentcase (ex.: `https://a-sua-app.up.railway.app`).
3. Quando terminar (3 a 5 min), abra a execução e descarregue o ficheiro **Rentcase-android-apk**; dentro está `app-debug.apk`.
4. Envie o APK para o telemóvel e instale (permitir "fontes desconhecidas"). Serve para uso interno da equipa.

Para publicar na Google Play é preciso uma conta de programador (25 USD, uma vez) e um APK/AAB assinado (Android Studio: Build → Generate Signed Bundle).

## iOS
Precisa de um **Mac com Xcode** e de uma conta **Apple Developer** (99 USD/ano). O iPhone não instala apps sem isto.
```
cd mobile
npm install
RENTCASE_URL=https://a-sua-app.up.railway.app npx cap add ios
RENTCASE_URL=https://a-sua-app.up.railway.app npx cap sync ios
npx cap open ios
```
No Xcode: escolha a sua equipa em *Signing & Capabilities*, ligue o iPhone e carregue em ▶ para testar; para distribuir à equipa, *Product → Archive → Distribute App → TestFlight*. Como a app é de uso interno, use TestFlight ou "Custom App" (Apple Business Manager). A App Store pública pode recusar apps que só mostram um site.

## Alternativa sem lojas
A Rentcase também é instalável como app (PWA): no Android (Chrome) → menu → *Instalar app*; no iPhone (Safari) → Partilhar → *Adicionar ao ecrã principal*.

## Nota sobre os QR
Os QR das etiquetas abrem a Rentcase no browser do telemóvel. Em ambos os casos, depois de iniciar sessão a leitura funciona como na versão web.
