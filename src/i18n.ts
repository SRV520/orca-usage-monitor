// Bilingual dictionary (EN / RU) for panel UI and status bar.
// Zero node:* imports: shared between worker and components panel.
import type { PeriodKey, ProviderFilter, QuotaErrorKind } from './protocol.ts'

export type UiLocale = 'en' | 'ru'
export type LanguageSetting = 'auto' | UiLocale

export interface UiMessages {
  panelTitle: string
  updatedLabel: string
  readingLogs: string
  waitingData: string
  refresh: string
  refreshing: string
  subscriptionsToggleLabel: string
  subscriptionsTitle: string
  subAntigravityLabel: string
  subCodexLabel: string
  subClaudeLabel: string
  subOpenCodeLabel: string
  subGeminiCliLabel: string
  periods: Record<PeriodKey, string>
  providers: Record<ProviderFilter, string>
  loadErrorTitle: string
  quotasErrorTitle: string
  pricingErrorTitle: string
  scanningMessage: string
  scanningSpinnerLabel: string
  allProvidersDisabledTitle: string
  allProvidersDisabledDesc: string
  limitsHeading: string
  noQuotasForFilter: string
  notConnected: string
  noData: string
  errorLabel: string
  window5h: string
  windowWeek: string
  windowMonth: string
  leftLabel: string
  resetLabel: string
  resetSoon: string
  weekBadge: string
  fiveHourBadge: string
  monthBadge: string
  activeAccountBadge: string
  summaryTitle: string
  totalTokens: string
  stepsShort: string
  apiCost: string
  estimatedPricingHint: string
  publicPricingHint: string
  newInput: string
  cacheWritePrefix: string
  cacheRead: string
  cachePercentSuffix: string
  outputLabel: string
  outputIncludesThinking: string
  thinkingPart: (val: string) => string
  equiv100Title: string
  equivPreliminaryBadge: string
  equivSinceResetBadge: string
  unpricedCalloutTitle: string
  unpricedCalloutBody: (count: number, list: string, truncated: boolean) => string
  unpricedLabel: string
  unpricedTableShort: string
  byModelHeading: string
  expandEfforts: string
  groupEfforts: string
  dailyBudgetTodayLabel: string
  dailyBudgetAvgLabel: (avg: string) => string
  dailyBudgetDaysOver: (over: number, total: number) => string
  statusBarTooltipBudget: string
  exportCsv: string
  exportMd: string
  exportCsvTooltip: string
  exportMdTooltip: string
  exportErrorTitle: string
  noUsageTitle: string
  noUsageDesc: string
  modelInShort: string
  modelCacheShort: string
  modelOutShort: string
  byDayHeading: string
  tableLabel: string
  colDate: string
  colTokens: string
  colCost: string
  emptyTable: string
  cachedQuotasPrefix: string
  quotasFetchFailedPrefix: string
  orcaCliUnavailable: string
  quotaErrorTexts: Record<QuotaErrorKind, string>
  scanFailedPrefix: string
  statusBarDefault: string
  statusBarTooltipTitle: string
  statusBarTooltipToday: string
  statusBarTooltipToggle: string
  unknownModel: string
  jsonErrorPrefix: string
  jsonMustBeObject: string
  jsonEmptyKey: string
  jsonEntryMustBeObject: (key: string) => string
  jsonInputOutputRequired: (key: string) => string
  jsonCacheRatesInvalid: (key: string) => string
}

export const MESSAGES: Record<UiLocale, UiMessages> = {
  en: {
    panelTitle: 'Usage & Quotas',
    updatedLabel: 'Updated',
    readingLogs: 'Reading logs...',
    waitingData: 'Waiting for data',
    refresh: 'Refresh',
    refreshing: 'Reading...',
    subscriptionsToggleLabel: 'Tracked subscriptions',
    subscriptionsTitle: 'Tracked subscriptions',
    subAntigravityLabel: 'Antigravity (Gemini + Claude/GPT)',
    subCodexLabel: 'Codex (OpenAI)',
    subClaudeLabel: 'Claude Code (standalone)',
    subOpenCodeLabel: 'OpenCode (SQLite + Go)',
    subGeminiCliLabel: 'Gemini CLI (~/.gemini/tmp)',
    periods: {
      today: 'Today',
      '7d': '7d',
      quota_week: 'Quota week',
      '30d': '30d',
      all: 'All'
    },
    providers: {
      all: 'All',
      antigravity: 'Antigravity',
      codex: 'Codex',
      claude: 'Claude',
      opencode: 'OpenCode',
      gemini: 'Gemini CLI'
    },
    loadErrorTitle: 'Load error',
    quotasErrorTitle: 'Quotas',
    pricingErrorTitle: 'Pricing (customPricingJson)',
    scanningMessage: 'Scanning local logs and fetching quotas...',
    scanningSpinnerLabel: 'Loading data',
    allProvidersDisabledTitle: 'Providers disabled',
    allProvidersDisabledDesc:
      'Enable at least one provider in the plugin settings or subscription switcher.',
    limitsHeading: 'Limits (quotas)',
    noQuotasForFilter: 'No quota buckets for the selected filter.',
    notConnected: 'not connected',
    noData: 'no data',
    errorLabel: 'error',
    window5h: '5h',
    windowWeek: 'Week',
    windowMonth: 'Mo',
    leftLabel: 'left',
    resetLabel: 'reset',
    resetSoon: 'soon',
    weekBadge: 'wk',
    fiveHourBadge: '5h',
    monthBadge: 'mo',
    activeAccountBadge: 'active',
    summaryTitle: 'Period summary',
    totalTokens: 'Total tokens',
    stepsShort: 'steps',
    apiCost: 'API cost',
    estimatedPricingHint: 'estimated rates (~)',
    publicPricingHint: 'public API rates',
    newInput: 'New input',
    cacheWritePrefix: 'cache write',
    cacheRead: 'Cache read',
    cachePercentSuffix: 'cache',
    outputLabel: 'Output',
    outputIncludesThinking: ' (incl. thinking)',
    thinkingPart: (val) => ` (thinking ${val})`,
    equiv100Title: '100% weekly quota equivalent',
    equivPreliminaryBadge: 'preliminary (<10% used)',
    equivSinceResetBadge: 'counted since reset',
    unpricedCalloutTitle: 'Some models have no rate',
    unpricedCalloutBody: (count, list, truncated) =>
      `Unpriced (${count}): ${list}${truncated ? '...' : ''}. You can add rates in customPricingJson.`,
    unpricedLabel: 'unpriced',
    unpricedTableShort: 'n/a',
    byModelHeading: 'By model',
    expandEfforts: 'By level',
    groupEfforts: 'Group levels',
    dailyBudgetTodayLabel: 'Daily budget (today)',
    dailyBudgetAvgLabel: (avg) => `Avg/day: ${avg}`,
    dailyBudgetDaysOver: (over, total) => `over ${over}/${total}d`,
    statusBarTooltipBudget: 'Daily budget',
    exportCsv: 'CSV',
    exportMd: 'MD',
    exportCsvTooltip: 'Export period report as CSV',
    exportMdTooltip: 'Export period report as Markdown',
    exportErrorTitle: 'Export error',
    noUsageTitle: 'No usage for period',
    noUsageDesc: 'Try selecting "30d" or "All".',
    modelInShort: 'in',
    modelCacheShort: 'cache',
    modelOutShort: 'out',
    byDayHeading: 'By day',
    tableLabel: 'Usage by day',
    colDate: 'Date',
    colTokens: 'Tokens',
    colCost: 'API $',
    emptyTable: 'No entries for the selected period',
    cachedQuotasPrefix: 'Showing cached quotas:',
    quotasFetchFailedPrefix: 'Failed to fetch quotas:',
    orcaCliUnavailable: 'Orca CLI unavailable',
    quotaErrorTexts: {
      cached_timeout: 'Showing cached quotas — Orca CLI timed out while refreshing accounts.',
      cached_cli_failed: 'Showing cached quotas — Orca CLI was busy or restarting.',
      cached_parse_error: 'Showing cached quotas — unexpected response from Orca CLI.',
      unavailable_timeout: 'Quotas unavailable — Orca CLI timed out while refreshing accounts.',
      unavailable_cli_missing: 'Quotas unavailable — Orca CLI binary was not found on this host.',
      unavailable_cli_failed: 'Quotas unavailable — Orca CLI was busy or restarting.',
      unavailable_parse_error: 'Quotas unavailable — unexpected response from Orca CLI.'
    },
    scanFailedPrefix: 'Failed to scan logs:',
    statusBarDefault: 'Quotas',
    statusBarTooltipTitle: 'Usage & Quota Monitor',
    statusBarTooltipToday: 'Today',
    statusBarTooltipToggle: 'Click to toggle sidebar',
    unknownModel: 'Unknown model',
    jsonErrorPrefix: 'JSON error in customPricingJson:',
    jsonMustBeObject:
      'customPricingJson must be a JSON object like {"model*": {"input": ..., "output": ...}}.',
    jsonEmptyKey: 'customPricingJson contains an empty model key.',
    jsonEntryMustBeObject: (key) => `Pricing entry for "${key}" must be an object.`,
    jsonInputOutputRequired: (key) =>
      `Entry "${key}" requires non-negative numeric input and output fields.`,
    jsonCacheRatesInvalid: (key) =>
      `Entry "${key}" cacheRead and cacheWrite fields must be non-negative numbers.`
  },
  ru: {
    panelTitle: 'Квоты и токены',
    updatedLabel: 'Обновлено',
    readingLogs: 'Чтение логов...',
    waitingData: 'Ожидание данных',
    refresh: 'Обновить',
    refreshing: 'Читаю...',
    subscriptionsToggleLabel: 'Отслеживаемые подписки',
    subscriptionsTitle: 'Отслеживаемые подписки',
    subAntigravityLabel: 'Antigravity (Gemini + Claude/GPT)',
    subCodexLabel: 'Codex (OpenAI)',
    subClaudeLabel: 'Claude Code (отдельная подписка)',
    subOpenCodeLabel: 'OpenCode (SQLite + Go)',
    subGeminiCliLabel: 'Gemini CLI (~/.gemini/tmp)',
    periods: {
      today: 'Сегодня',
      '7d': '7д',
      quota_week: 'Квотная неделя',
      '30d': '30д',
      all: 'Всё'
    },
    providers: {
      all: 'Все',
      antigravity: 'Antigravity',
      codex: 'Codex',
      claude: 'Claude',
      opencode: 'OpenCode',
      gemini: 'Gemini CLI'
    },
    loadErrorTitle: 'Ошибка загрузки',
    quotasErrorTitle: 'Квоты',
    pricingErrorTitle: 'Тарифы (customPricingJson)',
    scanningMessage: 'Сканирую локальные логи и запрашиваю квоты...',
    scanningSpinnerLabel: 'Загрузка данных',
    allProvidersDisabledTitle: 'Провайдеры отключены',
    allProvidersDisabledDesc:
      'Включите хотя бы одного провайдера в настройках плагина или в переключателе подписок.',
    limitsHeading: 'Лимиты (квоты)',
    noQuotasForFilter: 'Нет корзин квот для выбранного фильтра.',
    notConnected: 'не подключён',
    noData: 'нет данных',
    errorLabel: 'ошибка',
    window5h: '5ч',
    windowWeek: 'Нед',
    windowMonth: 'Мес',
    leftLabel: 'ост.',
    resetLabel: 'сброс',
    resetSoon: 'скоро',
    weekBadge: 'нед',
    fiveHourBadge: '5ч',
    monthBadge: 'мес',
    activeAccountBadge: 'актив.',
    summaryTitle: 'Сводка за период',
    totalTokens: 'Всего токенов',
    stepsShort: 'шаг.',
    apiCost: 'API-стоимость',
    estimatedPricingHint: 'оценочные прайсы (~)',
    publicPricingHint: 'открытые тарифы',
    newInput: 'Новый ввод',
    cacheWritePrefix: 'зап. кеша',
    cacheRead: 'Кеш (чтение)',
    cachePercentSuffix: 'кеша',
    outputLabel: 'Вывод',
    outputIncludesThinking: ' (вкл. thinking)',
    thinkingPart: (val) => ` (из них think ${val})`,
    equiv100Title: 'Эквивалент 100% недельной квоты',
    equivPreliminaryBadge: 'предварительно (<10% квоты)',
    equivSinceResetBadge: 'расчёт после сброса',
    unpricedCalloutTitle: 'Часть моделей без тарифа',
    unpricedCalloutBody: (count, list, truncated) =>
      `Без оценки (${count}): ${list}${truncated ? '...' : ''}. Можно задать в настройке customPricingJson.`,
    unpricedLabel: 'тариф не задан',
    unpricedTableShort: 'н/д',
    byModelHeading: 'По моделям',
    expandEfforts: 'По уровням',
    groupEfforts: 'Свернуть уровни',
    dailyBudgetTodayLabel: 'Дневной бюджет (сегодня)',
    dailyBudgetAvgLabel: (avg) => `Средн./день: ${avg}`,
    dailyBudgetDaysOver: (over, total) => `превышен ${over}/${total} дн.`,
    statusBarTooltipBudget: 'Дневной бюджет',
    exportCsv: 'CSV',
    exportMd: 'MD',
    exportCsvTooltip: 'Сохранить отчёт за период в CSV',
    exportMdTooltip: 'Сохранить отчёт за период в Markdown',
    exportErrorTitle: 'Ошибка экспорта',
    noUsageTitle: 'Нет расхода за период',
    noUsageDesc: 'Попробуйте выбрать «30д» или «Всё».',
    modelInShort: 'вв',
    modelCacheShort: 'кеш',
    modelOutShort: 'выв',
    byDayHeading: 'По дням',
    tableLabel: 'Расход по дням',
    colDate: 'Дата',
    colTokens: 'Токены',
    colCost: 'API $',
    emptyTable: 'За выбранный период записей нет',
    cachedQuotasPrefix: 'Показаны кэшированные квоты:',
    quotasFetchFailedPrefix: 'Не удалось получить квоты:',
    orcaCliUnavailable: 'orca CLI недоступен',
    quotaErrorTexts: {
      cached_timeout: 'Показаны сохранённые квоты — Orca CLI не успел ответить за отведённое время.',
      cached_cli_failed: 'Показаны сохранённые квоты — Orca CLI был занят или перезапускался.',
      cached_parse_error: 'Показаны сохранённые квоты — получен некорректный ответ от Orca CLI.',
      unavailable_timeout: 'Квоты недоступны — Orca CLI не успел ответить за отведённое время.',
      unavailable_cli_missing: 'Квоты недоступны — исполняемый файл Orca CLI не найден.',
      unavailable_cli_failed: 'Квоты недоступны — Orca CLI был занят или перезапускался.',
      unavailable_parse_error: 'Квоты недоступны — получен некорректный ответ от Orca CLI.'
    },
    scanFailedPrefix: 'Ошибка сканирования логов:',
    statusBarDefault: 'Квоты',
    statusBarTooltipTitle: 'Монитор квот и токенов',
    statusBarTooltipToday: 'Сегодня',
    statusBarTooltipToggle: 'Нажмите, чтобы показать или скрыть панель',
    unknownModel: 'Неизвестная модель',
    jsonErrorPrefix: 'Ошибка JSON в customPricingJson:',
    jsonMustBeObject:
      'customPricingJson должен быть JSON-объектом вида {"model*": {"input": ..., "output": ...}}.',
    jsonEmptyKey: 'В customPricingJson найден пустой ключ модели.',
    jsonEntryMustBeObject: (key) => `Тариф для "${key}" должен быть объектом.`,
    jsonInputOutputRequired: (key) =>
      `Для "${key}" нужны неотрицательные числовые поля input и output.`,
    jsonCacheRatesInvalid: (key) =>
      `Для "${key}" поля cacheRead и cacheWrite должны быть неотрицательными числами.`
  }
}

export function resolveLocale(
  setting: LanguageSetting | undefined,
  envLocale?: string
): UiLocale {
  if (setting === 'ru' || setting === 'en') return setting
  if (typeof envLocale === 'string' && envLocale.trim().toLowerCase().startsWith('ru')) {
    return 'ru'
  }
  return 'en'
}

export function formatQuotaErrorText(
  kind: QuotaErrorKind | null | undefined,
  detail: string | null | undefined,
  locale: UiLocale
): string | null {
  const cleanedDetail = typeof detail === 'string' ? detail.trim() : ''
  if (kind) {
    const base = MESSAGES[locale].quotaErrorTexts[kind]
    if (cleanedDetail && cleanedDetail !== base && !cleanedDetail.startsWith(base)) {
      return `${base} (${cleanedDetail})`
    }
    return base
  }
  return cleanedDetail || null
}
