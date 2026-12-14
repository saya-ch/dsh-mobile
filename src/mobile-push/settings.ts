import { createElement, useSyncExternalStore } from 'react'
import type { MobilePushController, MobilePushSnapshot } from './client.js'
import type { PushPreferences } from './contracts.js'
import { requirePublicMobilePushSwitch, type MobilePushSwitchComponent } from './switch-component.js'
import type { MobileControlLocale } from '../client-messages.js'

export const MOBILE_PUSH_SETTINGS_ORDER = 120
export interface MobilePushSettingsProps { readonly controller: MobilePushController; readonly locale: MobileControlLocale; readonly switchComponent?: MobilePushSwitchComponent }
const copyByLocale = {
  en: { title: 'Web push notifications', desc: 'Receive notifications when this page is closed. Disable stops sends but keeps the browser subscription so it can be reused safely.', permission: { granted: 'System permission: granted. A reinstalled Home Screen app can inherit this site-level grant.', default: 'System permission: not decided.', denied: 'System permission: blocked.', unknown: 'System permission: unavailable.' }, enable: 'Enable', disable: 'Disable', test: 'Send test', testBusy: 'Sending…', accepted: 'Accepted by the push provider; lock-screen delivery is not confirmed.', install: 'Add this site to your Home Screen to enable push.', denied: 'Notifications are blocked in browser settings.', unsupported: 'Web push is not supported by this browser or setup, so notifications cannot be turned on here.', error: 'Could not update push settings. Try again.', timeout: 'The request timed out. Refresh to read the current state.', testFailed: 'The test notification could not be sent. Your notification settings are unchanged.', testRateLimited: 'Too many test notifications; wait a moment before trying again.', conflict: 'This device already has a push subscription for an earlier server key, so enabling cannot complete. Retrying will not fix this; the server operator must check the push key state first.', busy: 'Working…', categories: ['Questions', 'Plans', 'Approvals', 'Responses', 'Goals', 'Failures'] },
  zh: { title: '网页推送通知', desc: '关闭此页面后仍可接收通知。停用会停止发送，但保留浏览器订阅，便于安全地重新启用。', permission: { granted: '系统权限：已允许。重新安装的主屏幕 App 可能继承站点级授权。', default: '系统权限：尚未选择。', denied: '系统权限：已阻止。', unknown: '系统权限：不可读取。' }, enable: '启用', disable: '停用', test: '发送测试', testBusy: '发送中…', accepted: '推送服务商已接受；不代表锁屏一定送达。', install: '请将此网站添加到主屏幕以启用推送。', denied: '浏览器设置已阻止通知。', unsupported: '此浏览器或当前环境不支持网页推送，因此无法在这里开启通知。', error: '无法更新推送设置，请重试。', timeout: '请求超时。请刷新以读取当前状态。', testFailed: '测试通知未能发送。通知设置保持不变。', testRateLimited: '测试通知发送过于频繁，请稍后再试。', conflict: '此设备已存在与旧服务器密钥绑定的推送订阅，因此无法完成启用。重试无法解决；请先由服务器管理员检查推送密钥状态。', busy: '处理中…', categories: ['问题', '计划', '审批', '回复', '目标', '失败'] },
  it: { title: 'Notifiche Web push', desc: 'Ricevi notifiche quando la pagina è chiusa. La disattivazione interrompe gli invii ma conserva l’iscrizione del browser per poterla riutilizzare.', permission: { granted: 'Permesso di sistema: concesso. Una Web App reinstallata può ereditare questa autorizzazione del sito.', default: 'Permesso di sistema: non ancora scelto.', denied: 'Permesso di sistema: bloccato.', unknown: 'Permesso di sistema: non disponibile.' }, enable: 'Attiva', disable: 'Disattiva', test: 'Invia test', testBusy: 'Invio…', accepted: 'Accettata dal provider; la consegna sulla schermata di blocco non è confermata.', install: 'Aggiungi il sito alla schermata Home per attivare il push.', denied: 'Le notifiche sono bloccate nelle impostazioni del browser.', unsupported: 'Questo browser o questa configurazione non supporta il Web push, quindi qui non è possibile attivare le notifiche.', error: 'Impossibile aggiornare le impostazioni push. Riprova.', timeout: 'La richiesta è scaduta. Aggiorna per leggere lo stato attuale.', testFailed: 'Impossibile inviare la notifica di test. Le impostazioni delle notifiche restano invariate.', testRateLimited: 'Troppe notifiche di test; attendi qualche istante prima di riprovare.', conflict: 'Questo dispositivo ha già una sottoscrizione push associata a una chiave server precedente, quindi l’attivazione non può completarsi. Riprovare non risolve il problema; l’operatore del server deve prima controllare lo stato della chiave push.', busy: 'Operazione…', categories: ['Domande', 'Piani', 'Approvazioni', 'Risposte', 'Obiettivi', 'Errori'] },
  ja: { title: 'Web プッシュ通知', desc: 'このページを閉じても通知を受け取れます。無効にすると送信は停止しますが、ブラウザの購読は安全に再利用できるよう保持されます。', permission: { granted: 'システム権限：許可済み。ホーム画面のアプリを再インストールすると、このサイト単位の許可が引き継がれる場合があります。', default: 'システム権限：未選択です。', denied: 'システム権限：ブロックされています。', unknown: 'システム権限：取得できません。' }, enable: '有効にする', disable: '無効にする', test: 'テスト送信', testBusy: '送信中…', accepted: 'プッシュ提供元は受け付けました。ロック画面への到達は確認されていません。', install: 'プッシュを有効にするには、このサイトをホーム画面に追加してください。', denied: 'ブラウザの設定で通知がブロックされています。', unsupported: 'このブラウザまたはこの環境は Web プッシュに対応していないため、ここでは通知を有効にできません。', error: 'プッシュ設定を更新できませんでした。もう一度お試しください。', timeout: 'リクエストがタイムアウトしました。更新して現在の状態を読み直してください。', testFailed: 'テスト通知を送信できませんでした。通知設定は変更されていません。', testRateLimited: 'テスト通知の送信が多すぎます。しばらく待ってからもう一度お試しください。', conflict: 'このデバイスには以前のサーバーキーに紐づくプッシュ購読が既にあるため、有効化を完了できません。再試行しても解決しません。まずサーバー管理者がプッシュキーの状態を確認してください。', busy: '処理中…', categories: ['質問', '計画', '承認', '応答', '目標', '失敗'] },
  ko: { title: '웹 푸시 알림', desc: '이 페이지를 닫아도 알림을 받을 수 있습니다. 비활성화하면 전송은 중단되지만 브라우저 구독은 안전하게 다시 사용할 수 있도록 유지됩니다.', permission: { granted: '시스템 권한: 허용됨. 홈 화면 앱을 다시 설치하면 이 사이트 수준 허용이 승계될 수 있습니다.', default: '시스템 권한: 아직 선택되지 않았습니다.', denied: '시스템 권한: 차단됨.', unknown: '시스템 권한: 읽을 수 없습니다.' }, enable: '사용', disable: '사용 안 함', test: '테스트 보내기', testBusy: '보내는 중…', accepted: '푸시 제공자가 수락했습니다. 잠금 화면 도달은 확인되지 않았습니다.', install: '푸시를 사용하려면 이 사이트를 홈 화면에 추가하세요.', denied: '브라우저 설정에서 알림이 차단되었습니다.', unsupported: '이 브라우저 또는 이 환경에서는 웹 푸시를 지원하지 않으므로 여기에서 알림을 켤 수 없습니다.', error: '푸시 설정을 업데이트할 수 없습니다. 다시 시도하세요.', timeout: '요청 시간이 초과되었습니다. 새로 고쳐 현재 상태를 확인하세요.', testFailed: '테스트 알림을 보내지 못했습니다. 알림 설정은 변경되지 않았습니다.', testRateLimited: '테스트 알림을 너무 많이 보냈습니다. 잠시 후 다시 시도하세요.', conflict: '이 기기에 이전 서버 키와 연결된 푸시 구독이 이미 있어 활성화를 완료할 수 없습니다. 다시 시도해도 해결되지 않으며, 먼저 서버 관리자가 푸시 키 상태를 확인해야 합니다.', busy: '처리 중…', categories: ['질문', '계획', '승인', '응답', '목표', '실패'] },
  es: { title: 'Notificaciones push web', desc: 'Recibe notificaciones aunque cierres esta página. Al desactivar se detienen los envíos, pero se conserva la suscripción del navegador para reutilizarla de forma segura.', permission: { granted: 'Permiso del sistema: concedido. Una app reinstalada en la pantalla de inicio puede heredar esta autorización del sitio.', default: 'Permiso del sistema: sin decidir.', denied: 'Permiso del sistema: bloqueado.', unknown: 'Permiso del sistema: no disponible.' }, enable: 'Activar', disable: 'Desactivar', test: 'Enviar prueba', testBusy: 'Enviando…', accepted: 'El proveedor de push la aceptó; no se confirma la entrega en la pantalla de bloqueo.', install: 'Agrega este sitio a la pantalla de inicio para activar las notificaciones push.', denied: 'Las notificaciones están bloqueadas en la configuración del navegador.', unsupported: 'Este navegador o esta configuración no admiten las notificaciones push web, así que aquí no se pueden activar.', error: 'No se pudo actualizar la configuración de notificaciones push. Inténtalo de nuevo.', timeout: 'La solicitud agotó el tiempo de espera. Actualiza para leer el estado actual.', testFailed: 'No se pudo enviar la notificación de prueba. Tu configuración de notificaciones no cambió.', testRateLimited: 'Demasiadas notificaciones de prueba; espera un momento antes de volver a intentarlo.', conflict: 'Este dispositivo ya tiene una suscripción push asociada a una clave de servidor anterior, así que la activación no puede completarse. Reintentar no lo soluciona; el operador del servidor debe revisar primero el estado de la clave push.', busy: 'Procesando…', categories: ['Preguntas', 'Planes', 'Aprobaciones', 'Respuestas', 'Objetivos', 'Errores'] },
  fr: { title: 'Notifications push web', desc: 'Recevoir des notifications même lorsque cette page est fermée. La désactivation arrête les envois mais conserve l’abonnement du navigateur afin qu’il puisse être réutilisé en toute sécurité.', permission: { granted: 'Autorisation système : accordée. Une appli réinstallée sur l’écran d’accueil peut hériter de cette autorisation au niveau du site.', default: 'Autorisation système : non choisie.', denied: 'Autorisation système : bloquée.', unknown: 'Autorisation système : indisponible.' }, enable: 'Activer', disable: 'Désactiver', test: 'Envoyer un test', testBusy: 'Envoi…', accepted: 'Acceptée par le fournisseur push ; la livraison sur l’écran de verrouillage n’est pas confirmée.', install: 'Ajouter ce site à l’écran d’accueil pour activer le push.', denied: 'Les notifications sont bloquées dans les paramètres du navigateur.', unsupported: 'Ce navigateur ou cette configuration ne prend pas en charge le push web ; les notifications ne peuvent donc pas être activées ici.', error: 'Impossible de mettre à jour les paramètres push. Réessayer.', timeout: 'La requête a expiré. Actualisez pour lire l’état actuel.', testFailed: 'La notification de test n’a pas pu être envoyée. Vos paramètres de notification restent inchangés.', testRateLimited: 'Trop de notifications de test ; attendez un instant avant de réessayer.', conflict: 'Cet appareil possède déjà un abonnement push lié à une ancienne clé serveur, l’activation ne peut donc pas aboutir. Réessayer n’y changera rien ; l’opérateur du serveur doit d’abord vérifier l’état de la clé push.', busy: 'Traitement…', categories: ['Questions', 'Plans', 'Approbations', 'Réponses', 'Objectifs', 'Échecs'] },
  de: { title: 'Web-Push-Benachrichtigungen', desc: 'Benachrichtigungen erhalten, auch wenn diese Seite geschlossen ist. Beim Deaktivieren werden keine Sendungen mehr ausgelöst, aber das Browser-Abonnement bleibt erhalten, damit es sicher wiederverwendet werden kann.', permission: { granted: 'Systemberechtigung: erteilt. Eine neu installierte Startbildschirm-App kann diese Freigabe auf Website-Ebene übernehmen.', default: 'Systemberechtigung: noch nicht entschieden.', denied: 'Systemberechtigung: blockiert.', unknown: 'Systemberechtigung: nicht verfügbar.' }, enable: 'Aktivieren', disable: 'Deaktivieren', test: 'Test senden', testBusy: 'Wird gesendet…', accepted: 'Vom Push-Anbieter angenommen; die Zustellung auf dem Sperrbildschirm ist nicht bestätigt.', install: 'Fügen Sie diese Website dem Startbildschirm hinzu, um Push zu aktivieren.', denied: 'Benachrichtigungen sind in den Browsereinstellungen blockiert.', unsupported: 'Dieser Browser bzw. diese Umgebung unterstützt Web-Push nicht; Benachrichtigungen lassen sich hier daher nicht aktivieren.', error: 'Die Push-Einstellungen konnten nicht aktualisiert werden. Versuchen Sie es erneut.', timeout: 'Die Anfrage ist abgelaufen. Aktualisieren Sie, um den aktuellen Stand zu lesen.', testFailed: 'Die Testbenachrichtigung konnte nicht gesendet werden. Ihre Benachrichtigungseinstellungen bleiben unverändert.', testRateLimited: 'Zu viele Testbenachrichtigungen; warten Sie einen Moment, bevor Sie es erneut versuchen.', conflict: 'Auf diesem Gerät besteht bereits ein Push-Abonnement für einen früheren Serverschlüssel, daher kann die Aktivierung nicht abgeschlossen werden. Ein erneuter Versuch hilft nicht; der Serverbetreiber muss zuerst den Zustand des Push-Schlüssels prüfen.', busy: 'Wird verarbeitet…', categories: ['Fragen', 'Pläne', 'Genehmigungen', 'Antworten', 'Ziele', 'Fehler'] },
} as const

const workerCopy = {
  en: {
    prepare: 'Prepare browser', preparing: 'Preparing browser…', prepareHint: 'Prepare Chrome for notifications. Then choose Enable to give permission.',
    repair: 'Repair', repairHint: 'The browser subscription no longer matches the saved settings. Repair it here or disable sends.',
    workerGranted: 'System permission: granted.', workerConflict: 'Another worker occupies the notification scope. It was not replaced.',
    providerUnsupported: 'Chrome returned a subscription that this server does not support.',
    suspendedHint: 'The server has paused delivery to this browser. You can still disable sends.', retryRead: 'Refresh settings',
    retiredHint: 'The push provider rejected this browser\'s saved push subscription, so it cannot deliver. Repair removes it. Nothing is removed until you choose Repair; Enable then creates a new subscription.',
    removedHint: 'The rejected subscription was removed. Choose Enable to create a new subscription.',
    stuckHint: 'The rejected subscription could not be removed from this browser. In Chrome\'s site settings, change this site\'s notification permission, then reload this page and choose Enable; if it still cannot be enabled, clear this site\'s data and pair again.',
  },
  zh: {
    prepare: '准备浏览器', preparing: '正在准备浏览器…', prepareHint: '先在 Chrome 中准备通知功能，再选择「启用」以授权。',
    repair: '修复', repairHint: '浏览器订阅与已保存的设置不再匹配。您可在此修复订阅或停止发送。',
    workerGranted: '系统权限：已允许。', workerConflict: '通知范围已被其他服务工作线程占用，未替换该线程。',
    providerUnsupported: 'Chrome 返回了此服务器不支持的订阅。',
    suspendedHint: '服务器已暂停向此浏览器发送通知。您仍可停用发送。', retryRead: '刷新设置',
    retiredHint: '推送服务商已拒绝此浏览器保存的推送订阅，因此无法送达。选择「修复」会将其移除。在您选择之前不会移除任何内容；随后选择「启用」会创建新的订阅。',
    removedHint: '被拒绝的订阅已移除。请选择「启用」创建新的订阅。',
    stuckHint: '无法从此浏览器移除被拒绝的订阅。请在 Chrome 的网站设置中更改此网站的通知权限，然后重新加载此页面并选择「启用」；如果仍无法启用，请清除此网站的数据并重新配对。',
  },
  it: {
    prepare: 'Prepara il browser', preparing: 'Preparazione del browser…', prepareHint: 'Prepara Chrome per le notifiche. Poi scegli «Attiva» per concedere il permesso.',
    repair: 'Ripristina', repairHint: 'L’iscrizione del browser non corrisponde più alle impostazioni salvate. Ripristinala qui o disattiva gli invii.',
    workerGranted: 'Permesso di sistema: concesso.', workerConflict: 'Un altro service worker occupa l’ambito delle notifiche. Non è stato sostituito.',
    providerUnsupported: 'Chrome ha restituito un’iscrizione non supportata da questo server.',
    suspendedHint: 'Il server ha sospeso l’invio a questo browser. Puoi comunque disattivare gli invii.', retryRead: 'Aggiorna impostazioni',
    retiredHint: 'Il provider push ha rifiutato l’iscrizione push salvata in questo browser, quindi non può consegnare. Ripristina la rimuove. Nulla viene rimosso finché non scegli Ripristina; Attiva creerà poi una nuova iscrizione.',
    removedHint: 'L’iscrizione rifiutata è stata rimossa. Scegli Attiva per creare una nuova iscrizione.',
    stuckHint: 'Impossibile rimuovere da questo browser l’iscrizione rifiutata. Nelle impostazioni dei siti di Chrome, modifica il permesso di notifiche di questo sito, poi ricarica questa pagina e scegli Attiva; se ancora non si può attivare, cancella i dati di questo sito e associa di nuovo il dispositivo.',
  },
  ja: {
    prepare: 'ブラウザを準備', preparing: 'ブラウザを準備中…', prepareHint: 'Chrome で通知の準備をしてから、「有効にする」を選んで通知を許可してください。',
    repair: '修復', repairHint: 'ブラウザの購読が保存済みの設定と一致しません。ここで購読を修復するか、送信を無効にしてください。',
    workerGranted: 'システム権限：許可済み。', workerConflict: '別のサービスワーカーが通知のスコープを使用しています。置き換えは行いませんでした。',
    providerUnsupported: 'Chrome がこのサーバーでサポートされていない購読を返しました。',
    suspendedHint: 'サーバーはこのブラウザへの配信を一時停止しています。送信を無効にすることはできます。', retryRead: '設定を再読み込み',
    retiredHint: 'プッシュ提供元がこのブラウザに保存されたプッシュ購読を拒否したため、通知を配信できません。「修復」で購読を削除します。「修復」を選ぶまでは何も削除されず、その後「有効にする」で新しい購読が作成されます。',
    removedHint: '拒否された購読は削除されました。「有効にする」を選んで新しい購読を作成してください。',
    stuckHint: '拒否された購読をこのブラウザから削除できませんでした。Chrome のサイト設定でこのサイトの通知権限を変更し、このページを再読み込みして「有効にする」を選んでください。それでも有効にできない場合は、このサイトのデータを消去して再度ペアリングしてください。',
  },
  ko: {
    prepare: '브라우저 준비', preparing: '브라우저 준비 중…', prepareHint: 'Chrome에서 알림을 준비한 다음 ‘사용’을 선택하여 권한을 허용하세요.',
    repair: '복구', repairHint: '브라우저 구독이 저장된 설정과 일치하지 않습니다. 여기에서 복구하거나 전송을 끄세요.',
    workerGranted: '시스템 권한: 허용됨.', workerConflict: '다른 서비스 워커가 알림 범위를 사용하고 있습니다. 기존 워커를 바꾸지 않았습니다.',
    providerUnsupported: 'Chrome에서 이 서버가 지원하지 않는 구독을 반환했습니다.',
    suspendedHint: '서버가 이 브라우저로 보내는 알림을 일시 중지했습니다. 전송을 끌 수 있습니다.', retryRead: '설정 새로고침',
    retiredHint: '푸시 제공자가 이 브라우저에 저장된 푸시 구독을 거부하여 알림을 보낼 수 없습니다. ‘복구’를 선택하면 구독이 제거됩니다. ‘복구’를 선택하기 전에는 아무것도 제거되지 않으며, 이후 ‘사용’을 선택하면 새 구독이 만들어집니다.',
    removedHint: '거부된 구독이 제거되었습니다. ‘사용’을 선택하여 새 구독을 만드세요.',
    stuckHint: '거부된 구독을 이 브라우저에서 제거할 수 없습니다. Chrome의 사이트 설정에서 이 사이트의 알림 권한을 변경한 뒤 이 페이지를 다시 불러오고 ‘사용’을 선택하세요. 그래도 사용할 수 없으면 이 사이트의 데이터를 지우고 다시 페어링하세요.',
  },
  es: {
    prepare: 'Preparar el navegador', preparing: 'Preparando el navegador…', prepareHint: 'Prepara Chrome para las notificaciones. Luego elige «Activar» para conceder el permiso.',
    repair: 'Reparar', repairHint: 'La suscripción del navegador ya no coincide con la configuración guardada. Repárala aquí o desactiva los envíos.',
    workerGranted: 'Permiso del sistema: concedido.', workerConflict: 'Otro service worker ocupa el ámbito de las notificaciones. No se reemplazó.',
    providerUnsupported: 'Chrome devolvió una suscripción que este servidor no admite.',
    suspendedHint: 'El servidor ha pausado los envíos a este navegador. Aún puedes desactivarlos.', retryRead: 'Actualizar configuración',
    retiredHint: 'El proveedor de push rechazó la suscripción push guardada en este navegador, así que no puede entregar. Reparar la elimina. No se elimina nada hasta que elijas Reparar; Activar creará luego una nueva suscripción.',
    removedHint: 'La suscripción rechazada se eliminó. Elige Activar para crear una nueva suscripción.',
    stuckHint: 'No se pudo eliminar de este navegador la suscripción rechazada. En la configuración de sitios de Chrome, cambia el permiso de notificaciones de este sitio, luego recarga esta página y elige Activar; si aún no se puede activar, borra los datos de este sitio y vuelve a emparejar el dispositivo.',
  },
  fr: {
    prepare: 'Préparer le navigateur', preparing: 'Préparation du navigateur…', prepareHint: 'Préparez Chrome à recevoir des notifications. Puis sélectionnez « Activer » pour donner votre autorisation.',
    repair: 'Réparer', repairHint: 'L’abonnement du navigateur ne correspond plus aux paramètres enregistrés. Réparez-le ici ou désactivez les envois.',
    workerGranted: 'Autorisation système : accordée.', workerConflict: 'Un autre service worker occupe le périmètre des notifications. Il n’a pas été remplacé.',
    providerUnsupported: 'Chrome a fourni un abonnement non pris en charge par ce serveur.',
    suspendedHint: 'Le serveur a suspendu les envois vers ce navigateur. Vous pouvez toujours les désactiver.', retryRead: 'Actualiser les paramètres',
    retiredHint: 'Le fournisseur push a refusé l’abonnement push enregistré dans ce navigateur, il ne peut donc pas le livrer. Réparer le supprime. Rien n’est supprimé tant que vous ne choisissez pas Réparer ; Activer créera ensuite un nouvel abonnement.',
    removedHint: 'L’abonnement refusé a été supprimé. Sélectionnez Activer pour créer un nouvel abonnement.',
    stuckHint: 'L’abonnement refusé n’a pas pu être supprimé de ce navigateur. Dans les paramètres de site de Chrome, modifiez l’autorisation de notification de ce site, puis rechargez cette page et sélectionnez Activer ; si l’activation reste impossible, effacez les données de ce site et appairez à nouveau l’appareil.',
  },
  de: {
    prepare: 'Browser vorbereiten', preparing: 'Browser wird vorbereitet…', prepareHint: 'Bereiten Sie Chrome für Benachrichtigungen vor. Wählen Sie dann „Aktivieren“, um sie zu erlauben.',
    repair: 'Reparieren', repairHint: 'Das Browser-Abonnement stimmt nicht mehr mit den gespeicherten Einstellungen überein. Reparieren Sie es hier oder deaktivieren Sie den Versand.',
    workerGranted: 'Systemberechtigung: erteilt.', workerConflict: 'Ein anderer Service Worker belegt den Bereich für Benachrichtigungen. Er wurde nicht ersetzt.',
    providerUnsupported: 'Chrome hat ein Abonnement zurückgegeben, das dieser Server nicht unterstützt.',
    suspendedHint: 'Der Server hat die Zustellung an diesen Browser pausiert. Sie können den Versand weiterhin deaktivieren.', retryRead: 'Einstellungen aktualisieren',
    retiredHint: 'Der Push-Anbieter hat das in diesem Browser gespeicherte Push-Abonnement abgelehnt, daher kann er nicht zustellen. Reparieren entfernt es. Nichts wird entfernt, bis Sie Reparieren wählen; Aktivieren erstellt dann ein neues Abonnement.',
    removedHint: 'Das abgelehnte Abonnement wurde entfernt. Wählen Sie Aktivieren, um ein neues Abonnement zu erstellen.',
    stuckHint: 'Das abgelehnte Abonnement konnte nicht aus diesem Browser entfernt werden. Ändern Sie in Chromes Website-Einstellungen die Benachrichtigungsberechtigung dieser Website, laden Sie diese Seite neu und wählen Sie Aktivieren; falls es sich weiterhin nicht aktivieren lässt, löschen Sie die Daten dieser Website und koppeln Sie das Gerät neu.',
  },
} as const

export const MOBILE_PUSH_SETTINGS_COPY = {
  en: { ...copyByLocale.en, ...workerCopy.en }, zh: { ...copyByLocale.zh, ...workerCopy.zh },
  it: { ...copyByLocale.it, ...workerCopy.it }, ja: { ...copyByLocale.ja, ...workerCopy.ja },
  ko: { ...copyByLocale.ko, ...workerCopy.ko }, es: { ...copyByLocale.es, ...workerCopy.es },
  fr: { ...copyByLocale.fr, ...workerCopy.fr }, de: { ...copyByLocale.de, ...workerCopy.de },
}

export const MOBILE_APNS_SETTINGS_COPY = {
  en: {
    title: 'iPhone push notifications', description: 'Receive notifications on this iPhone even when this page is closed.',
    unconfigured: 'Ask the computer operator to configure APNs in Mobile Access.', unsupported: 'iPhone push notifications are not available on this device or setup.',
    denied: 'Notifications are blocked in iOS Settings. You can allow them there.', repair: 'Repair',
    repairHint: 'The saved iPhone registration needs repair. Repair it here or disable sends.',
    tokenUnavailable: 'The app could not get a notification token from iOS. Try again.',
    grantSaveFailed: 'The app could not save your notification choice on this iPhone. Try again.',
    authorizationRequestFailed: 'The app could not request notification permission from iOS. Try again.',
    mismatch: 'The app no longer matches the saved APNs settings. If repair fails, ask the computer operator to check the APNs configuration.',
    refreshFailed: 'Could not read or refresh iPhone push settings. Refresh settings to try again.',
    permission: { granted: 'iOS permission: allowed.', default: 'iOS permission: not decided.', denied: 'iOS permission: blocked.', unknown: 'iOS permission: unavailable.' },
  },
  zh: {
    title: 'iPhone 推送通知', description: '关闭此页面后，仍可在此 iPhone 上接收通知。',
    unconfigured: '请让电脑管理员在「移动访问」中配置 APNs。', unsupported: '此设备或当前环境无法使用 iPhone 推送通知。',
    denied: 'iOS 设置已阻止通知。您可以前往设置允许通知。', repair: '修复',
    repairHint: '已保存的 iPhone 注册需要修复。您可在此修复或停用发送。',
    tokenUnavailable: 'App 无法从 iOS 获取通知令牌，请重试。',
    grantSaveFailed: 'App 无法在此 iPhone 上保存您的通知选择，请重试。',
    authorizationRequestFailed: 'App 无法向 iOS 请求通知权限，请重试。',
    mismatch: 'App 与已保存的 APNs 设置不再匹配。如果修复失败，请让电脑管理员检查 APNs 配置。',
    refreshFailed: '无法读取或刷新 iPhone 推送设置。请刷新设置后重试。',
    permission: { granted: 'iOS 权限：已允许。', default: 'iOS 权限：尚未选择。', denied: 'iOS 权限：已阻止。', unknown: 'iOS 权限：不可读取。' },
  },
  it: {
    title: 'Notifiche push su iPhone', description: 'Ricevi notifiche su questo iPhone anche quando la pagina è chiusa.',
    unconfigured: 'Chiedi all’operatore del computer di configurare APNs in Accesso mobile.', unsupported: 'Le notifiche push su iPhone non sono disponibili su questo dispositivo o con questa configurazione.',
    denied: 'Le notifiche sono bloccate nelle impostazioni di iOS. Puoi consentirle da lì.', repair: 'Ripristina',
    repairHint: 'La registrazione salvata per iPhone deve essere ripristinata. Ripristinala qui o disattiva gli invii.',
    tokenUnavailable: 'L’app non è riuscita a ottenere un token per le notifiche da iOS. Riprova.',
    grantSaveFailed: 'L’app non ha potuto salvare la scelta per le notifiche su questo iPhone. Riprova.',
    authorizationRequestFailed: 'L’app non ha potuto richiedere a iOS il permesso per le notifiche. Riprova.',
    mismatch: 'L’app non corrisponde più alle impostazioni APNs salvate. Se il ripristino non riesce, chiedi all’operatore del computer di controllare la configurazione APNs.',
    refreshFailed: 'Impossibile leggere o aggiornare le impostazioni push di iPhone. Aggiorna le impostazioni per riprovare.',
    permission: { granted: 'Permesso iOS: concesso.', default: 'Permesso iOS: non ancora scelto.', denied: 'Permesso iOS: bloccato.', unknown: 'Permesso iOS: non disponibile.' },
  },
  ja: {
    title: 'iPhone のプッシュ通知', description: 'このページを閉じていても、この iPhone で通知を受け取れます。',
    unconfigured: 'コンピューターの管理者に「モバイルアクセス」で APNs を設定するよう依頼してください。', unsupported: 'このデバイスまたは構成では iPhone のプッシュ通知を利用できません。',
    denied: 'iOS の設定で通知がブロックされています。設定から通知を許可できます。', repair: '修復',
    repairHint: '保存済みの iPhone の登録を修復する必要があります。ここで修復するか、送信を無効にしてください。',
    tokenUnavailable: 'アプリが iOS から通知トークンを取得できませんでした。もう一度お試しください。',
    grantSaveFailed: '通知の選択内容をこの iPhone に保存できませんでした。もう一度お試しください。',
    authorizationRequestFailed: 'iOS に通知の許可を要求できませんでした。もう一度お試しください。',
    mismatch: 'アプリと保存済みの APNs 設定が一致しません。修復できない場合は、コンピューターの管理者に APNs 設定の確認を依頼してください。',
    refreshFailed: 'iPhone のプッシュ設定を読み込み、または更新できませんでした。設定を再読み込みしてください。',
    permission: { granted: 'iOS の権限：許可済み。', default: 'iOS の権限：未選択。', denied: 'iOS の権限：ブロック済み。', unknown: 'iOS の権限：取得できません。' },
  },
  ko: {
    title: 'iPhone 푸시 알림', description: '이 페이지를 닫아도 이 iPhone에서 알림을 받을 수 있습니다.',
    unconfigured: '컴퓨터 관리자에게 모바일 액세스에서 APNs를 구성하도록 요청하세요.', unsupported: '이 기기 또는 구성에서는 iPhone 푸시 알림을 사용할 수 없습니다.',
    denied: 'iOS 설정에서 알림이 차단되었습니다. 설정에서 알림을 허용할 수 있습니다.', repair: '복구',
    repairHint: '저장된 iPhone 등록을 복구해야 합니다. 여기에서 복구하거나 전송을 끄세요.',
    tokenUnavailable: '앱이 iOS에서 알림 토큰을 가져오지 못했습니다. 다시 시도하세요.',
    grantSaveFailed: '앱이 이 iPhone에 알림 선택 사항을 저장하지 못했습니다. 다시 시도하세요.',
    authorizationRequestFailed: '앱이 iOS에 알림 권한을 요청하지 못했습니다. 다시 시도하세요.',
    mismatch: '앱이 저장된 APNs 설정과 일치하지 않습니다. 복구에 실패하면 컴퓨터 관리자에게 APNs 구성을 확인하도록 요청하세요.',
    refreshFailed: 'iPhone 푸시 설정을 읽거나 갱신하지 못했습니다. 설정을 새로고침한 후 다시 시도하세요.',
    permission: { granted: 'iOS 권한: 허용됨.', default: 'iOS 권한: 아직 선택되지 않음.', denied: 'iOS 권한: 차단됨.', unknown: 'iOS 권한: 확인할 수 없음.' },
  },
  es: {
    title: 'Notificaciones push del iPhone', description: 'Recibe notificaciones en este iPhone aunque cierres esta página.',
    unconfigured: 'Pide a la persona que administra el equipo que configure APNs en Acceso móvil.', unsupported: 'Las notificaciones push del iPhone no están disponibles en este dispositivo o con esta configuración.',
    denied: 'Las notificaciones están bloqueadas en los ajustes de iOS. Puedes permitirlas allí.', repair: 'Reparar',
    repairHint: 'Hay que reparar el registro guardado del iPhone. Repáralo aquí o desactiva los envíos.',
    tokenUnavailable: 'La app no pudo obtener un token de notificaciones de iOS. Inténtalo de nuevo.',
    grantSaveFailed: 'La app no pudo guardar tu elección de notificaciones en este iPhone. Inténtalo de nuevo.',
    authorizationRequestFailed: 'La app no pudo solicitar permiso a iOS para enviar notificaciones. Inténtalo de nuevo.',
    mismatch: 'La app ya no coincide con los ajustes de APNs guardados. Si no se puede reparar, pide a la persona que administra el equipo que revise la configuración de APNs.',
    refreshFailed: 'No se pudieron leer o actualizar los ajustes de notificaciones del iPhone. Actualiza los ajustes para volver a intentarlo.',
    permission: { granted: 'Permiso de iOS: concedido.', default: 'Permiso de iOS: sin decidir.', denied: 'Permiso de iOS: bloqueado.', unknown: 'Permiso de iOS: no disponible.' },
  },
  fr: {
    title: 'Notifications push sur iPhone', description: 'Recevez des notifications sur cet iPhone même lorsque cette page est fermée.',
    unconfigured: 'Demandez à la personne qui administre l’ordinateur de configurer APNs dans Accès mobile.', unsupported: 'Les notifications push sur iPhone ne sont pas disponibles sur cet appareil ou avec cette configuration.',
    denied: 'Les notifications sont bloquées dans les réglages iOS. Vous pouvez les y autoriser.', repair: 'Réparer',
    repairHint: 'L’inscription enregistrée pour cet iPhone doit être réparée. Réparez-la ici ou désactivez les envois.',
    tokenUnavailable: 'L’app n’a pas pu obtenir de jeton de notification auprès d’iOS. Réessayez.',
    grantSaveFailed: 'L’app n’a pas pu enregistrer votre choix de notifications sur cet iPhone. Réessayez.',
    authorizationRequestFailed: 'L’app n’a pas pu demander à iOS l’autorisation d’envoyer des notifications. Réessayez.',
    mismatch: 'L’app ne correspond plus aux réglages APNs enregistrés. Si la réparation échoue, demandez à la personne qui administre l’ordinateur de vérifier la configuration APNs.',
    refreshFailed: 'Impossible de lire ou d’actualiser les réglages push de l’iPhone. Actualisez les réglages pour réessayer.',
    permission: { granted: 'Autorisation iOS : accordée.', default: 'Autorisation iOS : non choisie.', denied: 'Autorisation iOS : bloquée.', unknown: 'Autorisation iOS : indisponible.' },
  },
  de: {
    title: 'iPhone-Push-Benachrichtigungen', description: 'Empfangen Sie Benachrichtigungen auf diesem iPhone, auch wenn diese Seite geschlossen ist.',
    unconfigured: 'Bitten Sie den Computeradministrator, APNs unter „Mobiler Zugriff“ einzurichten.', unsupported: 'iPhone-Push-Benachrichtigungen sind auf diesem Gerät oder mit dieser Konfiguration nicht verfügbar.',
    denied: 'Benachrichtigungen sind in den iOS-Einstellungen blockiert. Sie können sie dort erlauben.', repair: 'Reparieren',
    repairHint: 'Die gespeicherte iPhone-Registrierung muss repariert werden. Reparieren Sie sie hier oder deaktivieren Sie den Versand.',
    tokenUnavailable: 'Die App konnte keinen Benachrichtigungstoken von iOS abrufen. Versuchen Sie es erneut.',
    grantSaveFailed: 'Die App konnte Ihre Auswahl für Benachrichtigungen auf diesem iPhone nicht speichern. Versuchen Sie es erneut.',
    authorizationRequestFailed: 'Die App konnte bei iOS keine Berechtigung für Benachrichtigungen anfordern. Versuchen Sie es erneut.',
    mismatch: 'Die App passt nicht mehr zu den gespeicherten APNs-Einstellungen. Falls die Reparatur fehlschlägt, bitten Sie den Computeradministrator, die APNs-Konfiguration zu prüfen.',
    refreshFailed: 'Die iPhone-Push-Einstellungen konnten nicht gelesen oder aktualisiert werden. Aktualisieren Sie die Einstellungen und versuchen Sie es erneut.',
    permission: { granted: 'iOS-Berechtigung: erteilt.', default: 'iOS-Berechtigung: noch nicht entschieden.', denied: 'iOS-Berechtigung: blockiert.', unknown: 'iOS-Berechtigung: nicht verfügbar.' },
  },
} as const

const KEYS = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
function message(snapshot: MobilePushSnapshot, copy: (typeof MOBILE_PUSH_SETTINGS_COPY)[keyof typeof MOBILE_PUSH_SETTINGS_COPY]): string {
  if (snapshot.channel === 'worker') {
    if (snapshot.error === 'push.error.workerConflict') return copy.workerConflict
    if (snapshot.error === 'push.error.subscriptionConflict') return copy.conflict
    if (snapshot.error === 'push.error.unsupportedProvider') return copy.providerUnsupported
    if (snapshot.error === 'push.error.timeout') return copy.timeout
    if (snapshot.error === 'push.error.subscriptionRetired') return copy.retiredHint
    if (snapshot.error === 'push.error.subscriptionStuck') return copy.stuckHint
  if (snapshot.error === 'push.error.generic' || snapshot.error === 'push.error.stale') return copy.error
    if (snapshot.state === 'prepare') return snapshot.canDisable ? copy.repairHint : copy.prepareHint
    if (snapshot.state === 'repair') return copy.repairHint
    if (snapshot.state === 'suspended') return copy.suspendedHint
    if (snapshot.state === 'ready' && snapshot.error === 'push.repair.subscriptionRemoved') return copy.removedHint
  }
  if (snapshot.state === 'install') return copy.install
  if (snapshot.state === 'denied') return copy.denied
  if (snapshot.state === 'unsupported') return copy.unsupported
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.accepted') return copy.accepted
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.rateLimited') return copy.testRateLimited
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.failed') return copy.testFailed
  if (snapshot.state === 'failed' && snapshot.error === 'push.error.subscriptionConflict') return copy.conflict
  return snapshot.state === 'failed' ? copy.error : copy.desc
}

type SettingsCopy = (typeof MOBILE_PUSH_SETTINGS_COPY)[MobileControlLocale]
type ApnsCopy = (typeof MOBILE_APNS_SETTINGS_COPY)[MobileControlLocale]
const action = (label: string, invoke?: () => void) => createElement('button', {
  type: 'button', className: 'dsh-mobile-settings_selector', disabled: invoke === undefined, onClick: invoke,
}, label)
function testAction(snapshot: MobilePushSnapshot, copy: SettingsCopy, controller: MobilePushController) {
  return snapshot.state === 'enabled' ? createElement('button', {
    type: 'button', className: 'dsh-mobile-settings_selector', disabled: snapshot.testInFlight === true,
    'aria-busy': snapshot.testInFlight === true ? 'true' : undefined, onClick: () => void controller.sendTest(),
  }, snapshot.testInFlight ? copy.testBusy : copy.test) : null
}
function categoryGroup(prefs: PushPreferences | undefined, Switch: MobilePushSwitchComponent | undefined, copy: SettingsCopy, controller: MobilePushController, disabled?: boolean) {
  return prefs && Switch !== undefined ? createElement('div', { className: 'dsh-mobile-push-categories' }, ...KEYS.map((key, index) => {
    const name = copy.categories[index]
    if (name === undefined) return null
    return createElement('label', { key, className: 'dsh-mobile-push-category' },
      createElement('span', { className: 'dsh-mobile-push-categoryName' }, name),
      createElement(Switch, { checked: prefs[key], label: name, ...(disabled ? { disabled } : {}), onChange: (checked: boolean) => { void controller.updatePreferences({ ...prefs, [key]: checked }) } }))
  })) : null
}
function apnsFeedback(error: string | undefined, copy: SettingsCopy, native: ApnsCopy): string | undefined {
  switch (error) {
    case 'push.apns.tokenUnavailable': return native.tokenUnavailable
    case 'push.apns.grantSaveFailed': return native.grantSaveFailed
    case 'push.apns.authorizationRequestFailed': return native.authorizationRequestFailed
    case 'push.apns.mismatch': return native.mismatch
    case 'push.apns.refreshFailed': return native.refreshFailed
    case 'push.error.timeout': return copy.timeout
    case 'push.error.generic': return copy.error
    case 'push.test.accepted': return copy.accepted
    case 'push.test.rateLimited': return copy.testRateLimited
    case 'push.test.failed': return copy.testFailed
  }
}
function apnsMessage(snapshot: MobilePushSnapshot, copy: SettingsCopy, native: ApnsCopy): string {
  const blocked = snapshot.state === 'unsupported' ? native.unsupported : snapshot.state === 'unconfigured' ? native.unconfigured
    : snapshot.state === 'denied' ? native.denied : undefined
  const feedback = apnsFeedback(snapshot.error, copy, native)
  if (blocked !== undefined) return feedback === undefined ? blocked : `${blocked} ${feedback}`
  return feedback ?? (snapshot.state === 'repair' ? native.repairHint : native.description)
}
function apnsSettings(snapshot: MobilePushSnapshot, { controller, locale, switchComponent }: MobilePushSettingsProps, copy: SettingsCopy, lang: string) {
  const native = MOBILE_APNS_SETTINGS_COPY[locale]
  const { state, error } = snapshot
  const categories = state === 'enabled' || snapshot.preferencesPending === true
  const buttons: Array<ReturnType<typeof createElement> | null> = [testAction(snapshot, copy, controller)]
  if (state === 'pending') buttons.push(action(copy.busy))
  if (state === 'ready' || state === 'disabled') buttons.push(action(copy.enable, () => void controller.enableFromGesture()))
  if (state === 'repair') buttons.push(action(native.repair, () => void controller.enableFromGesture()))
  if (state === 'failed' || error === 'push.apns.refreshFailed' || error === 'push.error.timeout'
    || (state === 'enabled' && error === 'push.apns.tokenUnavailable')) {
    buttons.push(action(copy.retryRead, () => {
      if (controller.refreshFromGesture) controller.refreshFromGesture()
      else controller.refresh()
    }))
  }
  if (snapshot.canDisable && state !== 'pending') buttons.push(action(copy.disable, () => void controller.disable()))
  return createElement('div', { className: 'dsh-mobile-settings_row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 12 }, lang },
    createElement('div', { className: 'dsh-mobile-settings_rowText', style: { paddingRight: 0 } },
      createElement('div', { className: 'dsh-mobile-settings_title' }, native.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, apnsMessage(snapshot, copy, native)),
      createElement('div', { className: 'dsh-mobile-settings_desc' }, native.permission[snapshot.permission ?? 'unknown']),
      categories ? categoryGroup(snapshot.preferences, switchComponent ?? requirePublicMobilePushSwitch(), copy, controller, snapshot.testInFlight === true) : null,
    ),
    buttons.some(button => button !== null) ? createElement('div', { className: 'dsh-mobile-push-actions', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } }, ...buttons) : null,
  )
}
/**
 * Browser-only settings row; mounting it never requests permission or creates a subscription.
 *
 * Always returns a row: an `unsupported` snapshot has no usable capability, so it renders a
 * read-only explanation (title plus the reason) with no Switch, button or category control —
 * hiding the whole row left affected browsers with no hint that the feature exists.
 */
export function MobilePushSettings({ controller, locale, switchComponent }: MobilePushSettingsProps): ReturnType<typeof createElement> {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
  const lang = locale === 'zh' ? 'zh-CN' : locale
  if (snapshot.channel === 'apns') return apnsSettings(snapshot, { controller, locale, ...(switchComponent === undefined ? {} : { switchComponent }) }, copy, lang)
  if (snapshot.state === 'unsupported' && !snapshot.canDisable) {
    // No capability means no honest control: never paint a Switch or action that cannot work.
    // `preferences` may still be present (host push disabled), which is why this branch is
    // decided by state alone and never renders the category group.
    return createElement('div', { className: 'dsh-mobile-settings_row', lang },
      // No trailing control in this row, so the text column takes the full width instead of
      // reserving the 48px selector gutter the shared row style normally leaves.
      createElement('div', { className: 'dsh-mobile-settings_rowText', style: { paddingRight: 0 } },
        createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
        createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, message(snapshot, copy)),
      ),
    )
  }
  const prefs = snapshot.preferences
  const worker = snapshot.channel === 'worker'
  // Actual public DSH Switch, provided by the shell module loader at render time (or
  // injected by an owning fixture); without it the category controls are withdrawn
  // rather than replaced with a painted approximation.
  const Switch = switchComponent ?? requirePublicMobilePushSwitch()
  const permission = typeof Notification === 'undefined' ? 'unknown' : Notification.permission
  const workerAction = (): ReturnType<typeof createElement> | null => {
    switch (snapshot.state) {
      case 'prepare': return action(copy.prepare, () => void controller.prepare())
      case 'preparing': return action(copy.preparing)
      case 'ready': case 'disabled': return action(copy.enable, () => void controller.enableFromGesture())
      case 'repair': return snapshot.error === 'push.error.subscriptionConflict' || snapshot.error === 'push.error.unsupportedProvider' || snapshot.error === 'push.error.subscriptionStuck'
        ? null : action(copy.repair, () => void controller.enableFromGesture())
      case 'failed': return action(copy.retryRead, () => controller.refresh())
      case 'pending': return action(copy.busy)
      default: return null
    }
  }
  // Keep this multi-row section independent of the shell's legacy settings
  // markers: the native category Switches need the full width, with actions below.
  return createElement('div', { className: 'dsh-mobile-settings_row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 12 }, lang },
    createElement('div', { className: 'dsh-mobile-settings_rowText', style: { paddingRight: 0 } },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, message(snapshot, copy)),
      createElement('div', { className: 'dsh-mobile-settings_desc' }, worker && permission === 'granted' ? copy.workerGranted : copy.permission[permission]),
      !worker || snapshot.state === 'enabled' || snapshot.preferencesPending === true ? categoryGroup(prefs, Switch, copy, controller) : null,
    ),
    createElement('div', { className: 'dsh-mobile-push-actions', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
      testAction(snapshot, copy, controller),
      worker ? workerAction() : snapshot.state === 'enabled' || snapshot.state === 'suspended' ? action(copy.disable, () => void controller.disable()) : snapshot.state === 'ready' || snapshot.state === 'failed' || snapshot.state === 'disabled' ? action(copy.enable, () => void controller.enableFromGesture()) : action(copy.busy),
      worker && snapshot.canDisable && snapshot.state !== 'pending' && snapshot.state !== 'preparing' ? action(copy.disable, () => void controller.disable()) : null,
    ),
  )
}
