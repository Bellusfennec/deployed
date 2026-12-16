const DICT = {
  en: {
    title: 'Deploys',
    signIn: 'Sign in',
    signInHint: 'Enter the administrator password.',
    password: 'Password',
    wrongPassword: 'Wrong password.',
    tooMany: 'Too many attempts. Wait a few minutes.',
    signOut: 'Sign out',
    projects: 'Projects',
    noProjects: 'No projects are configured.',
    back: 'All projects',
    deployNow: 'Deploy now',
    cancel: 'Cancel',
    rollBack: 'Roll back',
    rollBackTo: 'Roll back to this release',
    open: 'Open',
    idle: 'Idle',
    queued: 'Waiting',
    running: 'Running',
    success: 'Deployed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    skipped: 'Skipped',
    pending: 'Pending',
    never: 'Nothing deployed yet',
    rolledBackUntracked: 'Rolled back by the project’s own command; the commit that runs now is not tracked here.',
    deployed: 'Deployed',
    newest: 'Newest on the branch',
    upToDate: 'Up to date',
    behind: 'A newer commit is waiting',
    held: 'Held back: this commit failed or was rolled back. A new commit will deploy by itself.',
    firstDeploy: 'Watching. Press "Deploy now" to make the first deploy.',
    manualOnly: 'Automatic deploys are off for this project.',
    lastCheck: 'Checked',
    checkFailed: 'Cannot reach the repository',
    history: 'History',
    releases: 'Releases on the server',
    noRuns: 'No deploys yet.',
    noReleases: 'No earlier release to go back to.',
    current: 'running now',
    trigger: { poll: 'new commit', manual: 'by hand', rollback: 'roll back' },
    kind: { deploy: 'Deploy', rollback: 'Roll back' },
    steps: {
      fetch: 'Fetch',
      checkout: 'Check out',
      update: 'Update',
      switch: 'Switch',
      restart: 'Restart',
      health: 'Health check',
      rollback: 'Roll back',
    },
    log: 'Log',
    follow: 'Follow the log',
    live: 'Live',
    reconnecting: 'Reconnecting…',
    noLog: 'No output yet.',
    commit: 'Commit',
    duration: 'Duration',
    when: 'When',
    status: 'Status',
    by: 'by',
    ago: (s) => s,
    confirmRollback: 'Roll back to this release?',
    confirmYes: 'Roll back',
    confirmNo: 'Keep',
    started: 'Started',
    failedLoad: 'Could not load. Trying again…',
    theme: 'Theme',
    language: 'Language',
    runNotFound: 'This run no longer exists.',
    interrupted: 'The page lost the connection; the deploy itself keeps going.',
    done: (name, status) => `${name}: ${status}`,
    tabDeploy: 'deploy',
    tabMonitor: 'monitor',
    tabUnits: 'units',
    tabSettings: 'settings',
    charts: 'charts',
    noDataYet: 'data will appear after the first deploy',
    noDeploysYet: 'no deploys yet',
    sinceLast: 'since last',
    successRate: 'success',
    deploysPerDay: 'deploys/day',
    healthAttempts: 'health attempts',
    hideNoise: 'hide noise',
    downBtn: '↓ down',
    searchLog: 'filter log…',
    copyLog: 'copy',
    copied: 'copied',
    downloadLog: 'download',
    openInNewTab: 'Open in new tab',
    daemonLog: 'daemon log',
    stepLogs: 'step logs',
    recheck: '↻ check now',
    trafficChain: 'traffic:',
    hostNetChain: 'host net:',
    tlsCert: 'TLS certificate',
    incidentsFor: 'Incidents for',
    noIncidents: 'No outages recorded for this period.',
    ongoing: 'ongoing',
    incDeploy: 'deploy',
    incOutage: 'outage',
    updateBtn: 'update',
    updating: 'updating…',
    notRestarted: 'not restarted',
    watcherStopped: 'stopped',
    unitStart: 'Start',
    unitStop: 'Stop',
    unitRestart: 'Restart',
    confirmAction: 'Sure?',
    configTitle: 'Configuration (deployed.json)',
    saveReload: 'Save & reload',
    formatJson: 'Format JSON',
    pasteJson: 'Paste',
    pasteDenied: 'Clipboard access blocked — use Ctrl+V inside the editor',
    savedReloaded: 'Saved and reloaded.',
    uiPrefs: 'Interface preferences',
    timezone: 'Timezone',
    updatedAt: 'updated',
    noConnection: 'offline',
    expandMore: (n) => `▾ show all (${n} more)`,
    collapse: '▴ collapse',
    foldTip: 'all steps & logs',
    showHistory: 'history',
    showReleases: 'releases',
    tabForm: 'Form',
    tabJson: 'JSON',
    accentColor: 'Accent color',
    authMode: 'Password auth',
    authEnabledOpt: 'Enabled (scrypt password)',
    authDisabledOpt: 'Disabled (open LAN)',
    addProject: '+ Add project',
    addStep: '+ Add step',
    remove: 'Remove',
    commitsTitle: 'Commits in this deploy',
    deployStarted: 'Deploy started',
    deployCancelled: 'Cancelled',
    rollbackStarted: 'Rollback started',
    runSelected: (sha) => `Opened run ${sha || ''}`.trim(),
    shortcutsHint: '/ search · 1-4 tabs · Esc close',
    uiThemeDefault: 'Default theme',
    uiTitleLabel: 'Title',
    monInterval: 'Monitor interval (s)',
    monEnabled: 'Monitor enabled',
    autoReload: 'Auto-reload code',
    webUpdate: 'Web update button',
    defaultLang: 'Default language',
    serverPort: 'Listen port',
    basePath: 'Base path',
    allowedHosts: 'Allowed hosts (comma-separated)',
    linksSection: 'Header links',
    globalUnitsSection: 'Global systemd units',
    pollSeconds: 'Poll interval (s)',
    autoRollback: 'Auto-rollback',
    sshKey: 'SSH key path',
    primaryUnit: 'Primary systemd unit',
    healthUrl: 'Health check URL',
    continueOnError: 'continue on error',
    allowControl: 'allow start/stop/restart',
    unitsSection: 'Systemd units',
    logsSection: 'Log files',
    monitorChainSection: 'Monitor check chain',
    depsSection: 'Dependencies',
    addItem: 'Add',
    projName: 'Name',
    projRepo: 'Git repo',
    projBranch: 'Branch',
    projStrategy: 'Strategy',
    projWorkdir: 'Workdir',
    projReleaseDir: 'Releases dir',
    projAutoDeploy: 'Auto-deploy on push',
    projSteps: 'Build / deploy steps',
    viewBars: 'bars',
    viewLine: 'line',
    viewStats: 'stats',
    viewUptime: 'uptime',
    viewLatency: 'latency ms',
    statMin: 'min',
    statMed: 'med',
    statP95: 'p95',
    statMax: 'max',
    cmdPaletteHint: 'Type a command, project, or tab…',
    cmdEmpty: 'No matching commands',
    copyReport: 'Report',
    reportCopied: 'Diagnostic report copied',
    switchTo: 'Switch project',
    goToTab: 'Go to',
    actionRun: 'Action',
  },
  ru: {
    title: 'Деплои',
    signIn: 'Войти',
    signInHint: 'Введите пароль администратора.',
    password: 'Пароль',
    wrongPassword: 'Неверный пароль.',
    tooMany: 'Слишком много попыток. Подождите несколько минут.',
    signOut: 'Выйти',
    projects: 'Проекты',
    noProjects: 'Не настроено ни одного проекта.',
    back: 'Все проекты',
    deployNow: 'Выкатить сейчас',
    cancel: 'Отменить',
    rollBack: 'Откатить',
    rollBackTo: 'Откатиться на этот релиз',
    open: 'Открыть',
    idle: 'Ожидает',
    queued: 'В очереди',
    running: 'Идёт',
    success: 'Выкачено',
    failed: 'Ошибка',
    cancelled: 'Отменено',
    skipped: 'Пропущено',
    pending: 'Впереди',
    never: 'Ещё ничего не выкачено',
    rolledBackUntracked: 'Откат выполнен командой самого проекта; какой коммит работает сейчас, здесь не отслеживается.',
    deployed: 'Выкачено',
    newest: 'Последний в ветке',
    upToDate: 'Актуально',
    behind: 'Есть более новый коммит',
    held: 'Не выкатывается: этот коммит упал или был откачен. Новый коммит выкатится сам.',
    firstDeploy: 'Слежу за веткой. Нажмите «Выкатить сейчас», чтобы сделать первый деплой.',
    manualOnly: 'Для этого проекта автоматические деплои выключены.',
    lastCheck: 'Проверено',
    checkFailed: 'Нет доступа к репозиторию',
    history: 'История',
    releases: 'Релизы на сервере',
    noRuns: 'Деплоев ещё не было.',
    noReleases: 'Нет предыдущего релиза, на который можно откатиться.',
    current: 'работает сейчас',
    trigger: { poll: 'новый коммит', manual: 'вручную', rollback: 'откат' },
    kind: { deploy: 'Деплой', rollback: 'Откат' },
    steps: {
      fetch: 'Загрузка',
      checkout: 'Копия коммита',
      update: 'Обновление',
      switch: 'Переключение',
      restart: 'Перезапуск',
      health: 'Проверка здоровья',
      rollback: 'Откат',
    },
    log: 'Лог',
    follow: 'Следовать за логом',
    live: 'Идёт трансляция',
    reconnecting: 'Переподключение…',
    noLog: 'Вывода пока нет.',
    commit: 'Коммит',
    duration: 'Длительность',
    when: 'Когда',
    status: 'Статус',
    by: 'от',
    ago: (s) => s,
    confirmRollback: 'Откатиться на этот релиз?',
    confirmYes: 'Откатить',
    confirmNo: 'Оставить',
    started: 'Начато',
    failedLoad: 'Не удалось загрузить. Пробую снова…',
    theme: 'Тема',
    language: 'Язык',
    runNotFound: 'Этого запуска больше нет.',
    interrupted: 'Связь со страницей прервалась; сам деплой продолжается.',
    done: (name, status) => `${name}: ${status}`,
    tabDeploy: 'деплой',
    tabMonitor: 'монитор',
    tabUnits: 'юниты',
    tabSettings: 'настройки',
    charts: 'графики',
    noDataYet: 'данные появятся после первого деплоя',
    noDeploysYet: 'деплоев ещё не было',
    sinceLast: 'since last',
    successRate: 'success',
    deploysPerDay: 'deploys/day',
    healthAttempts: 'health attempts',
    hideNoise: 'скрыть шум',
    downBtn: '↓ вниз',
    searchLog: 'фильтр лога…',
    copyLog: 'копировать',
    copied: 'скопировано',
    downloadLog: 'скачать',
    openInNewTab: 'Открыть в новой вкладке',
    daemonLog: 'лог демона',
    stepLogs: 'логи шагов',
    recheck: '↻ проверить',
    trafficChain: 'трафик:',
    hostNetChain: 'сеть хоста:',
    tlsCert: 'TLS сертификат',
    incidentsFor: 'Инциденты за',
    noIncidents: 'Сбоев за выбранный период не зафиксировано.',
    ongoing: 'идёт сейчас',
    incDeploy: 'деплой',
    incOutage: 'сбой',
    updateBtn: 'обновить',
    updating: 'обновление…',
    notRestarted: 'не перезапущен',
    watcherStopped: 'остановлен',
    unitStart: 'Start',
    unitStop: 'Stop',
    unitRestart: 'Restart',
    confirmAction: 'Точно?',
    configTitle: 'Конфигурация (deployed.json)',
    saveReload: 'Сохранить и применить',
    formatJson: 'Форматировать',
    pasteJson: 'Вставить',
    pasteDenied: 'Браузер ограничил доступ к буферу — вставьте через Ctrl+V в поле',
    savedReloaded: 'Сохранено и применено.',
    uiPrefs: 'Настройки интерфейса',
    timezone: 'Часовой пояс',
    updatedAt: 'обновлено',
    noConnection: 'нет связи',
    expandMore: (n) => `▾ показать всё (ещё ${n})`,
    collapse: '▴ свернуть',
    foldTip: 'все шаги и логи',
    showHistory: 'история',
    showReleases: 'релизы',
    tabForm: 'Форма',
    tabJson: 'JSON',
    accentColor: 'Акцентный цвет',
    authMode: 'Авторизация по паролю',
    authEnabledOpt: 'Включена (пароль scrypt)',
    authDisabledOpt: 'Выключена (локальная сеть)',
    addProject: '+ Добавить проект',
    addStep: '+ Добавить шаг',
    remove: 'Удалить',
    commitsTitle: 'Коммиты в этом деплое',
    deployStarted: 'Деплой запущен',
    deployCancelled: 'Отменено',
    rollbackStarted: 'Откат запущен',
    runSelected: (sha) => `Открыт запуск ${sha || ''}`.trim(),
    shortcutsHint: '/ поиск · 1-4 вкладки · Esc закрыть',
    uiThemeDefault: 'Тема по умолчанию',
    uiTitleLabel: 'Заголовок',
    monInterval: 'Интервал монитора (с)',
    monEnabled: 'Мониторинг включён',
    autoReload: 'Автоперезапуск при обновлении кода',
    webUpdate: 'Кнопка обновления в шапке',
    defaultLang: 'Язык по умолчанию',
    serverPort: 'Порт сервера',
    basePath: 'Базовый путь (basePath)',
    allowedHosts: 'Разрешённые домены (через запятую)',
    linksSection: 'Ссылки в шапке',
    globalUnitsSection: 'Глобальные systemd-юниты',
    pollSeconds: 'Интервал опроса Git (с)',
    autoRollback: 'Автооткат',
    sshKey: 'Путь к SSH-ключу',
    primaryUnit: 'Основной systemd-юнит',
    healthUrl: 'URL проверки здоровья (health)',
    continueOnError: 'не прерывать при ошибке',
    allowControl: 'управление start/stop/restart',
    unitsSection: 'Systemd-юниты',
    logsSection: 'Файлы логов',
    monitorChainSection: 'Цепочка проверок монитора',
    depsSection: 'Зависимости',
    addItem: 'Добавить',
    projName: 'Название',
    projRepo: 'Git-репозиторий',
    projBranch: 'Ветка',
    projStrategy: 'Стратегия',
    projWorkdir: 'Рабочая папка',
    projReleaseDir: 'Папка релизов',
    projAutoDeploy: 'Автодеплой при пуше',
    projSteps: 'Шаги сборки и деплоя',
    viewBars: 'бары',
    viewLine: 'линия',
    viewStats: 'сводка',
    viewUptime: 'аптайм',
    viewLatency: 'задержка ms',
    statMin: 'min',
    statMed: 'med',
    statP95: 'p95',
    statMax: 'max',
    cmdPaletteHint: 'Команда, проект или вкладка…',
    cmdEmpty: 'Ничего не найдено',
    copyReport: 'Отчёт',
    reportCopied: 'Отчёт скопирован в буфер',
    switchTo: 'Проект',
    goToTab: 'Вкладка',
    actionRun: 'Действие',
  },
};

let lang = 'en';
try {
  const saved = localStorage.getItem('deployed.lang');
  lang = saved && DICT[saved] ? saved : 'en';
} catch {
  lang = 'en';
}

export const getLang = () => lang;
export function setLang(next) {
  lang = DICT[next] ? next : 'en';
  document.documentElement.lang = lang;
  try {
    localStorage.setItem('deployed.lang', lang);
  } catch {
    /* the choice just is not remembered */
  }
}
document.documentElement.lang = lang;

/** t('steps.fetch') or t('done', a, b) for entries that are functions. */
export function t(key, ...args) {
  const value = key.split('.').reduce((o, k) => o?.[k], DICT[lang]) ?? key.split('.').reduce((o, k) => o?.[k], DICT.en) ?? key;
  return typeof value === 'function' ? value(...args) : value;
}

export function relativeTime(iso, now = Date.now()) {
  if (!iso) return '';
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' });
  const abs = Math.abs(seconds);
  if (abs < 45) return lang === 'ru' ? 'только что' : 'just now';
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86400), 'day');
}

let timezone = 'local';
try {
  const savedTz = localStorage.getItem('deployed.tz');
  if (savedTz) timezone = savedTz;
} catch {
  /* ignore */
}
export const getTimezone = () => timezone;
export function setTimezone(tz) {
  timezone = tz || 'local';
  try {
    if (timezone === 'local') localStorage.removeItem('deployed.tz');
    else localStorage.setItem('deployed.tz', timezone);
  } catch {
    /* ignore */
  }
}

function tzOpts(extra = {}) {
  return timezone && timezone !== 'local' ? { ...extra, timeZone: timezone } : extra;
}

export function fmtSec(s) {
  if (s == null || !Number.isFinite(s)) return '–';
  if (s < 60) return Math.round(s) + 's';
  if (s < 600) return Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm';
  return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
}

export function fmtDateTime(epochSec) {
  return new Date(epochSec * 1000).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-GB', tzOpts({
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }));
}

export function fmtTime(epochSec) {
  return new Date(epochSec * 1000).toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-GB', tzOpts({
    hour: '2-digit',
    minute: '2-digit',
  }));
}

export function fmtNowTime() {
  return new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-GB', tzOpts());
}

export function fmtDayKey(epochSec) {
  return new Date(epochSec * 1000).toLocaleDateString('sv-SE', tzOpts());
}

export function duration(ms) {
  if (ms === null || ms === undefined || ms < 0) return '';
  return fmtSec(ms / 1000);
}
