import type { SupportedLanguage } from './_all';

type Labels = { upgrade: string; upgrading: string; restarting: string; failed: string; confirm: string };
export const cliUpdateLabels: Record<SupportedLanguage, Labels> = {
    'zh-Hans': {
        upgrade: '升级',
        upgrading: '正在升级',
        restarting: '正在重启守护进程',
        failed: '升级失败',
        confirm: '升级会重启守护进程，设备将短暂离线。',
    },
    'zh-Hant': {
        upgrade: '升級',
        upgrading: '正在升級',
        restarting: '正在重新啟動背景服務',
        failed: '升級失敗',
        confirm: '升級會重新啟動背景服務，裝置將短暫離線。',
    },
    en: {
        upgrade: 'Upgrade',
        upgrading: 'Upgrading',
        restarting: 'Restarting daemon',
        failed: 'Upgrade failed',
        confirm: 'The daemon will restart and the device will briefly go offline.',
    },
    ja: {
        upgrade: 'アップグレード',
        upgrading: '更新中',
        restarting: 'デーモンを再起動中',
        failed: '更新に失敗しました',
        confirm: 'デーモンが再起動し、端末は一時的にオフラインになります。',
    },
    ru: {
        upgrade: 'Обновить',
        upgrading: 'Обновление',
        restarting: 'Перезапуск службы',
        failed: 'Ошибка обновления',
        confirm: 'Служба перезапустится, и устройство ненадолго отключится.',
    },
    pl: {
        upgrade: 'Aktualizuj',
        upgrading: 'Aktualizowanie',
        restarting: 'Ponowne uruchamianie usługi',
        failed: 'Aktualizacja nie powiodła się',
        confirm: 'Usługa uruchomi się ponownie i urządzenie na chwilę utraci połączenie.',
    },
    es: {
        upgrade: 'Actualizar',
        upgrading: 'Actualizando',
        restarting: 'Reiniciando el servicio',
        failed: 'Error al actualizar',
        confirm: 'El servicio se reiniciará y el dispositivo se desconectará brevemente.',
    },
    it: {
        upgrade: 'Aggiorna',
        upgrading: 'Aggiornamento',
        restarting: 'Riavvio del servizio',
        failed: 'Aggiornamento non riuscito',
        confirm: 'Il servizio verrà riavviato e il dispositivo si disconnetterà per un momento.',
    },
    pt: {
        upgrade: 'Atualizar',
        upgrading: 'Atualizando',
        restarting: 'Reiniciando o serviço',
        failed: 'Falha na atualização',
        confirm: 'O serviço será reiniciado e o dispositivo ficará offline por alguns instantes.',
    },
    ca: {
        upgrade: 'Actualitza',
        upgrading: 'Actualitzant',
        restarting: 'Reiniciant el servei',
        failed: 'Ha fallat l’actualització',
        confirm: 'El servei es reiniciarà i el dispositiu es desconnectarà breument.',
    },
};
