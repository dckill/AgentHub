import type { SupportedLanguage } from './_all';
import type { FolderColor } from '@/utils/projectIcons';

type FolderLabels = {
    title: string;
    hint: string;
    colors: Record<FolderColor, string>;
};

export const projectFolderLabels: Record<SupportedLanguage, FolderLabels> = {
    en: {
        title: 'Folder and symbol',
        hint: 'The symbol color adapts to the folder.',
        colors: {
            amber: 'Amber',
            sky: 'Sky blue',
            mint: 'Mint',
            indigo: 'Indigo',
            orange: 'Orange',
            pink: 'Rose',
            purple: 'Purple',
            slate: 'Slate',
        },
    },
    'zh-Hans': {
        title: '文件夹与符号',
        hint: '选择文件夹颜色和符号，符号会自动配色。',
        colors: {
            amber: '琥珀黄',
            sky: '天蓝',
            mint: '薄荷绿',
            indigo: '靛蓝',
            orange: '橙色',
            pink: '玫瑰粉',
            purple: '紫色',
            slate: '石板灰',
        },
    },
    'zh-Hant': {
        title: '資料夾與符號',
        hint: '選擇資料夾顏色和符號，符號會自動配色。',
        colors: {
            amber: '琥珀黃',
            sky: '天藍',
            mint: '薄荷綠',
            indigo: '靛藍',
            orange: '橙色',
            pink: '玫瑰粉',
            purple: '紫色',
            slate: '石板灰',
        },
    },
    ja: {
        title: 'フォルダと記号',
        hint: '記号の色はフォルダに合わせて自動で変わります。',
        colors: {
            amber: '琥珀色',
            sky: '空色',
            mint: 'ミント',
            indigo: '藍色',
            orange: 'オレンジ',
            pink: 'ローズ',
            purple: '紫',
            slate: 'スレート',
        },
    },
    ca: {
        title: 'Carpeta i símbol',
        hint: 'El símbol adopta un color a joc amb la carpeta.',
        colors: {
            amber: 'Ambre',
            sky: 'Blau cel',
            mint: 'Menta',
            indigo: 'Indi',
            orange: 'Taronja',
            pink: 'Rosa',
            purple: 'Violeta',
            slate: 'Pissarra',
        },
    },
    it: {
        title: 'Cartella e simbolo',
        hint: 'Il colore del simbolo si adatta a quello della cartella.',
        colors: {
            amber: 'Ambra',
            sky: 'Azzurro',
            mint: 'Menta',
            indigo: 'Indaco',
            orange: 'Arancione',
            pink: 'Rosa',
            purple: 'Viola',
            slate: 'Ardesia',
        },
    },
    pt: {
        title: 'Pasta e símbolo',
        hint: 'A cor do símbolo se adapta à cor da pasta.',
        colors: {
            amber: 'Âmbar',
            sky: 'Azul-celeste',
            mint: 'Menta',
            indigo: 'Índigo',
            orange: 'Laranja',
            pink: 'Rosa',
            purple: 'Roxo',
            slate: 'Ardósia',
        },
    },
    ru: {
        title: 'Папка и символ',
        hint: 'Цвет символа подбирается под цвет папки.',
        colors: {
            amber: 'Янтарный',
            sky: 'Голубой',
            mint: 'Мятный',
            indigo: 'Индиго',
            orange: 'Оранжевый',
            pink: 'Розовый',
            purple: 'Фиолетовый',
            slate: 'Серый',
        },
    },
    es: {
        title: 'Carpeta y símbolo',
        hint: 'El color del símbolo se adapta al de la carpeta.',
        colors: {
            amber: 'Ámbar',
            sky: 'Celeste',
            mint: 'Menta',
            indigo: 'Índigo',
            orange: 'Naranja',
            pink: 'Rosa',
            purple: 'Violeta',
            slate: 'Pizarra',
        },
    },
    pl: {
        title: 'Folder i symbol',
        hint: 'Kolor symbolu dopasowuje się do koloru folderu.',
        colors: {
            amber: 'Bursztynowy',
            sky: 'Błękitny',
            mint: 'Miętowy',
            indigo: 'Indygo',
            orange: 'Pomarańczowy',
            pink: 'Różowy',
            purple: 'Fioletowy',
            slate: 'Łupkowy',
        },
    },
};
