// Native Orca right-sidebar panel ("ui": "components") with EN / RU localization.
// No build step, no DOM tags, no React hooks — state lives in atoms.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  derived,
  EmptyState,
  env,
  files,
  Grid,
  Heading,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Table,
  Text,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone
} from 'orca'
import { buildUsageView } from './aggregator.ts'
import { buildCsvExport, buildMarkdownExport } from './export.ts'
import {
  formatBudgetTarget,
  formatPercent,
  formatResetTime,
  formatShortDate,
  formatTokens,
  formatUsd,
  quotaBadgeLabel
} from './format.ts'
import { MESSAGES, resolveLocale, type UiLocale, type UiMessages } from './i18n.ts'
import type {
  PeriodKey,
  ProviderFilter,
  QuotaBucket,
  QuotaGroupId,
  UsageSnapshot
} from './protocol.ts'

const PERIOD_KEYS: readonly PeriodKey[] = ['today', '7d', 'quota_week', '30d', 'all']
const PROVIDER_KEYS: readonly ProviderFilter[] = ['all', 'antigravity', 'codex', 'claude']

// Persistent panel filters
const periodAtom = atom<PeriodKey>('usage-monitor.period', '7d', { persist: 'plugin' })
const providerAtom = atom<ProviderFilter>('usage-monitor.provider', 'all', { persist: 'plugin' })
const groupModelsAtom = atom<boolean>('usage-monitor.groupModels', true, { persist: 'plugin' })

// Runtime snapshot state
const snapshotAtom = atom<UsageSnapshot | null>(null)
const loadingAtom = atom<boolean>(false)
const refreshingAtom = atom<boolean>(false)
const loadErrorAtom = atom<string | null>(null)
const exportErrorAtom = atom<string | null>(null)

const localeAtom = derived<UiLocale>(() => {
  const snap = read(snapshotAtom)
  return resolveLocale(snap?.settings.language, env.locale)
})

const viewAtom = derived(() => {
  const snap = read(snapshotAtom)
  if (!snap) return null
  const nowMs = snap.updatedAt > 0 ? snap.updatedAt : Date.now()
  return buildUsageView(snap, read(periodAtom), read(providerAtom), nowMs, read(localeAtom), {
    groupModels: read(groupModelsAtom)
  })
})

let requestSeq = 0

async function loadSnapshot(mode: 'get' | 'refresh'): Promise<void> {
  const seq = ++requestSeq
  if (mode === 'refresh') {
    set(refreshingAtom, true)
  } else if (!read(snapshotAtom)) {
    set(loadingAtom, true)
  }
  set(loadErrorAtom, null)

  try {
    const snap =
      mode === 'refresh'
        ? await plugin.request('usage.refresh', { forceQuotas: true, locale: env.locale })
        : await plugin.request('usage.getSnapshot')
    if (seq !== requestSeq) return
    set(snapshotAtom, snap)
  } catch (err) {
    if (seq !== requestSeq) return
    set(loadErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    if (seq === requestSeq) {
      set(loadingAtom, false)
      set(refreshingAtom, false)
    }
  }
}

async function exportReport(kind: 'csv' | 'md'): Promise<void> {
  const snap = read(snapshotAtom)
  const view = read(viewAtom)
  if (!snap || !view) return
  const locale = read(localeAtom)
  set(exportErrorAtom, null)

  try {
    const out =
      kind === 'csv'
        ? buildCsvExport(view, snap, locale)
        : buildMarkdownExport(view, snap, locale)
    await files.saveAs({
      suggestedName: out.filename,
      mimeType: kind === 'csv' ? 'text/csv;charset=utf-8' : 'text/markdown;charset=utf-8',
      data: out.content
    })
  } catch (err) {
    set(exportErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('usage.changed', () => {
      void loadSnapshot('get')
    })
  )
  void loadSnapshot('get')
}

function quotaUsageTone(usedPercent: number): Tone {
  if (usedPercent >= 90) return 'danger'
  if (usedPercent >= 70) return 'warning'
  return 'success'
}

function providerBadgeTone(group: QuotaGroupId): Tone {
  switch (group) {
    case 'agy-gemini':
      return 'accent'
    case 'agy-3p':
      return 'warning'
    case 'codex':
      return 'success'
    case 'claude':
      return 'neutral'
  }
}

function QuotaRow(props: {
  bucket: QuotaBucket
  nowMs: number
  locale: UiLocale
  t: UiMessages
}) {
  const { bucket, nowMs, locale, t } = props
  if (bucket.status === 'disconnected') {
    return (
      <Box padding="sm" border radius="md" background="muted">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" weight="medium" truncate>
            {bucket.label}
          </Text>
          <Badge tone="neutral">{t.notConnected}</Badge>
        </Row>
      </Box>
    )
  }

  if (bucket.status === 'error' || bucket.status === 'unavailable') {
    return (
      <Box padding="sm" border radius="md" background="muted" gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" weight="medium" truncate>
            {bucket.label}
          </Text>
          <Badge tone={bucket.status === 'error' ? 'danger' : 'neutral'}>
            {bucket.status === 'error' ? t.errorLabel : t.noData}
          </Badge>
        </Row>
        {bucket.error ? (
          <Text size="xs" muted truncate>
            {bucket.error}
          </Text>
        ) : null}
      </Box>
    )
  }

  const s = bucket.session
  const w = bucket.weekly
  const mainUsed = Math.max(s?.usedPercent ?? 0, w?.usedPercent ?? 0)
  const sReset = s ? formatResetTime(s.resetsAt, s.resetDescription, nowMs, locale) : '—'
  const wReset = w ? formatResetTime(w.resetsAt, w.resetDescription, nowMs, locale) : '—'

  return (
    <Box padding="sm" border radius="md" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="semibold" truncate>
          {bucket.label}
        </Text>
        <Badge tone={quotaUsageTone(mainUsed)}>
          {w
            ? `${t.weekBadge} ${formatPercent(w.usedPercent)}`
            : s
              ? `${t.fiveHourBadge} ${formatPercent(s.usedPercent)}`
              : 'ok'}
        </Badge>
      </Row>
      {s ? (
        <Stack gap="none">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>
              {t.window5h}: {formatPercent(s.usedPercent)} ({t.leftLabel}{' '}
              {formatPercent(100 - s.usedPercent)})
            </Text>
            <Text size="xs" muted>
              {t.resetLabel} {sReset}
            </Text>
          </Row>
          <Progress label={`${bucket.shortLabel} ${t.window5h}`} labelHidden value={s.usedPercent} />
        </Stack>
      ) : null}
      {w ? (
        <Stack gap="none">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>
              {t.windowWeek}: {formatPercent(w.usedPercent)} ({t.leftLabel}{' '}
              {formatPercent(100 - w.usedPercent)})
            </Text>
            <Text size="xs" muted>
              {t.resetLabel} {wReset}
            </Text>
          </Row>
          <Progress
            label={`${bucket.shortLabel} ${t.windowWeek}`}
            labelHidden
            value={w.usedPercent}
          />
        </Stack>
      ) : null}
    </Box>
  )
}

function MetricTile(props: { label: string; value: string; hint?: string; tone?: Tone }) {
  return (
    <Box padding="xs" border radius="sm" background="muted" gap="none">
      <Text size="xs" muted truncate>
        {props.label}
      </Text>
      <Text size="sm" weight="semibold" tone={props.tone} truncate>
        {props.value}
      </Text>
      {props.hint ? (
        <Text size="xs" muted truncate>
          {props.hint}
        </Text>
      ) : null}
    </Box>
  )
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const locale = read(localeAtom)
  const t = MESSAGES[locale]
  const view = read(viewAtom)
  const period = read(periodAtom)
  const provider = read(providerAtom)
  const groupModels = read(groupModelsAtom)
  const loading = read(loadingAtom)
  const refreshing = read(refreshingAtom)
  const loadError = read(loadErrorAtom)
  const exportError = read(exportErrorAtom)
  const nowMs = snap && snap.updatedAt > 0 ? snap.updatedAt : Date.now()
  const currentYear = new Date(nowMs).getFullYear()

  const dailyColumns: readonly TableColumn[] = [
    { key: 'date', label: t.colDate, width: 'sm' },
    { key: 'tokens', label: t.colTokens, align: 'end', width: 'auto' },
    { key: 'cost', label: t.colCost, align: 'end', width: 'sm' }
  ]

  const dailyRows: TableRow[] = (view?.daily ?? []).map((d) => ({
    key: d.date,
    cells: {
      date: formatShortDate(d.date, currentYear),
      tokens: formatTokens(d.totalTokens),
      cost:
        d.costUsd === null
          ? t.unpricedTableShort
          : `${formatUsd(d.costUsd, d.estimated, locale)}${d.hasUnpriced ? '*' : ''}`
    }
  }))

  return (
    <Stack gap="md">
      {/* 1. Control bar */}
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Stack gap="none">
            <Heading level={2}>{t.panelTitle}</Heading>
            {snap && snap.updatedAt > 0 ? (
              <Text size="xs" muted>
                {t.updatedLabel} <RelativeTime at={snap.updatedAt} muted />
              </Text>
            ) : (
              <Text size="xs" muted>
                {loading ? t.readingLogs : t.waitingData}
              </Text>
            )}
          </Stack>
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={refreshing || loading}
            onPress={() => void loadSnapshot('refresh')}
          >
            {refreshing ? t.refreshing : t.refresh}
          </Button>
        </Row>

        <Row gap="xs" wrap>
          {PERIOD_KEYS.map((key) => (
            <Button
              key={key}
              size="xs"
              variant={period === key ? 'solid' : 'ghost'}
              tone={period === key ? 'accent' : 'neutral'}
              onPress={() => set(periodAtom, key)}
            >
              {t.periods[key]}
            </Button>
          ))}
        </Row>

        <Row gap="xs" wrap>
          {PROVIDER_KEYS.map((key) => (
            <Button
              key={key}
              size="xs"
              variant={provider === key ? 'solid' : 'outline'}
              tone={provider === key ? 'accent' : 'neutral'}
              onPress={() => set(providerAtom, key)}
            >
              {t.providers[key]}
            </Button>
          ))}
        </Row>
      </Stack>

      {loadError ? (
        <Callout tone="danger" title={t.loadErrorTitle} icon="error">
          {loadError}
        </Callout>
      ) : null}

      {exportError ? (
        <Callout tone="danger" title={t.exportErrorTitle} icon="error">
          {exportError}
        </Callout>
      ) : null}

      {snap?.quotasError ? (
        <Callout tone="warning" title={t.quotasErrorTitle} icon="warning">
          {snap.quotasError}
        </Callout>
      ) : null}

      {view?.customPricingError ? (
        <Callout tone="warning" title={t.pricingErrorTitle} icon="warning">
          {view.customPricingError}
        </Callout>
      ) : null}

      {loading && !snap ? (
        <Row gap="xs" align="center">
          <Spinner label={t.scanningSpinnerLabel} />
          <Text size="xs" muted>
            {t.scanningMessage}
          </Text>
        </Row>
      ) : null}

      {view && !view.hasAnyEnabledProvider ? (
        <EmptyState
          title={t.allProvidersDisabledTitle}
          description={t.allProvidersDisabledDesc}
          icon="settings"
        />
      ) : null}

      {view && view.hasAnyEnabledProvider ? (
        <Stack gap="md">
          {/* 2. Limits (quotas) */}
          <Stack gap="xs">
            <Heading level={3}>{t.limitsHeading}</Heading>
            {view.visibleQuotas.length === 0 ? (
              <Text size="xs" muted>
                {t.noQuotasForFilter}
              </Text>
            ) : (
              <Stack gap="xs">
                {view.visibleQuotas.map((bucket) => (
                  <QuotaRow
                    key={bucket.id}
                    bucket={bucket}
                    nowMs={nowMs}
                    locale={locale}
                    t={t}
                  />
                ))}
              </Stack>
            )}
          </Stack>

          {/* 3. Period summary */}
          <Card title={t.summaryTitle}>
            <Stack gap="xs">
              <Grid columns={2} gap="xs">
                <MetricTile
                  label={t.totalTokens}
                  value={formatTokens(view.summary.totalTokens)}
                  hint={`${view.summary.tokens.steps} ${t.stepsShort}`}
                />
                <MetricTile
                  label={t.apiCost}
                  value={formatUsd(view.summary.costUsd, view.summary.estimated, locale)}
                  hint={view.summary.estimated ? t.estimatedPricingHint : t.publicPricingHint}
                  tone={
                    view.summary.costUsd === null
                      ? 'warning'
                      : period === 'today' && view.budget
                        ? view.budget.tone
                        : 'accent'
                  }
                />
                <MetricTile
                  label={t.newInput}
                  value={formatTokens(view.summary.tokens.input)}
                  hint={
                    view.summary.tokens.cacheWrite > 0
                      ? `${t.cacheWritePrefix} ${formatTokens(view.summary.tokens.cacheWrite)}`
                      : undefined
                  }
                />
                <MetricTile
                  label={t.cacheRead}
                  value={formatTokens(view.summary.tokens.cacheRead)}
                  hint={`${formatPercent(view.summary.cachePercent, 1)} ${t.cachePercentSuffix}`}
                />
              </Grid>

              {view.budget ? (
                <Box padding="xs" border={view.budget.tone} radius="sm" background="muted" gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Text size="xs" weight="medium" truncate>
                      {t.dailyBudgetTodayLabel}
                    </Text>
                    <Badge tone={view.budget.tone}>
                      {formatUsd(view.budget.todayCostUsd, false, locale)} /{' '}
                      {formatBudgetTarget(view.budget.targetUsd)} (
                      {formatPercent(view.budget.todayPercent)})
                    </Badge>
                  </Row>
                  <Progress
                    label={t.dailyBudgetTodayLabel}
                    labelHidden
                    value={Math.min(100, Math.max(0, view.budget.todayPercent))}
                  />
                  {period !== 'today' && view.budget.periodAvgDailyUsd !== null ? (
                    <Row justify="between" align="center" gap="xs">
                      <Text size="xs" muted>
                        {t.dailyBudgetAvgLabel(formatUsd(view.budget.periodAvgDailyUsd, false, locale))}
                      </Text>
                      {view.budget.daysOverBudget > 0 ? (
                        <Text size="xs" tone="warning">
                          {t.dailyBudgetDaysOver(
                            view.budget.daysOverBudget,
                            view.budget.periodActiveDays
                          )}
                        </Text>
                      ) : null}
                    </Row>
                  ) : null}
                </Box>
              ) : null}

              <Row justify="between" align="center" gap="xs">
                <Text size="xs" muted>
                  {t.outputLabel}
                  {view.summary.tokens.reasoning > 0 ? t.outputIncludesThinking : ''}
                </Text>
                <Text size="xs" weight="medium">
                  {formatTokens(view.summary.tokens.output)}
                  {view.summary.tokens.reasoning > 0
                    ? t.thinkingPart(formatTokens(view.summary.tokens.reasoning))
                    : ''}
                </Text>
              </Row>

              {view.quotaEquivalents.length > 0 ? (
                <Box padding="xs" border radius="sm" background="muted" gap="xs">
                  <Text size="xs" weight="semibold">
                    {t.equiv100Title}
                  </Text>
                  {view.quotaEquivalents.map((eq) => (
                    <Row key={eq.quotaGroup} justify="between" align="center" gap="xs">
                      <Text size="xs" muted truncate>
                        {quotaBadgeLabel(eq.quotaGroup)} ({formatPercent(eq.usedPercent)})
                      </Text>
                      <Text size="xs" weight="medium">
                        {formatTokens(eq.equiv100Tokens)}
                        {eq.equiv100CostUsd !== null
                          ? ` · ${formatUsd(eq.equiv100CostUsd, eq.weekEstimated, locale)}`
                          : ''}
                      </Text>
                    </Row>
                  ))}
                </Box>
              ) : null}

              {view.summary.hasUnpriced ? (
                <Callout tone="warning" title={t.unpricedCalloutTitle} icon="warning">
                  {t.unpricedCalloutBody(
                    view.summary.unpricedModelCount,
                    view.summary.unpricedModels.slice(0, 4).join(', '),
                    view.summary.unpricedModels.length > 4
                  )}
                </Callout>
              ) : null}
            </Stack>
          </Card>

          {/* 4. By model */}
          <Stack gap="xs">
            <Row justify="between" align="center" gap="xs">
              <Row gap="xs" align="center">
                <Heading level={3}>{t.byModelHeading}</Heading>
                <Text size="xs" muted>
                  {view.models.length}
                </Text>
              </Row>
              {view.hasGroupingCandidates ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={groupModels ? 'expand' : 'collapse'}
                  onPress={() => set(groupModelsAtom, !groupModels)}
                >
                  {groupModels ? t.expandEfforts : t.groupEfforts}
                </Button>
              ) : null}
            </Row>
            {view.models.length === 0 ? (
              <EmptyState title={t.noUsageTitle} description={t.noUsageDesc} icon="bar-chart-3" />
            ) : (
              <Stack gap="xs">
                {view.models.map((m) => (
                  <Box key={m.key} padding="xs" border radius="sm" background="card" gap="none">
                    <Row justify="between" align="center" gap="xs">
                      <Row gap="xs" align="center">
                        <Badge tone={providerBadgeTone(m.quotaGroup)}>
                          {quotaBadgeLabel(m.quotaGroup)}
                        </Badge>
                        <Text size="xs" weight="medium" truncate>
                          {m.displayName}
                        </Text>
                        {groupModels && m.efforts.length > 0 ? (
                          <Text size="xs" muted truncate>
                            {m.efforts.join(' · ')}
                          </Text>
                        ) : null}
                      </Row>
                      <Text
                        size="xs"
                        weight="semibold"
                        tone={m.unknownPricing ? 'warning' : 'neutral'}
                      >
                        {formatUsd(m.costUsd, m.estimated, locale)}
                      </Text>
                    </Row>
                    <Row justify="between" align="center" gap="xs">
                      <Text size="xs" muted truncate>
                        {t.modelInShort} {formatTokens(m.tokens.input)} / {t.modelCacheShort}{' '}
                        {formatTokens(m.tokens.cacheRead)} / {t.modelOutShort}{' '}
                        {formatTokens(m.tokens.output)}
                      </Text>
                      <Text size="xs" muted>
                        {m.tokens.steps} {t.stepsShort}
                      </Text>
                    </Row>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>

          {/* 5. By day */}
          <Stack gap="xs">
            <Row justify="between" align="center" gap="xs">
              <Heading level={3}>{t.byDayHeading}</Heading>
              <Row gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  icon="download"
                  tooltip={t.exportCsvTooltip}
                  disabled={!snap || view.summary.totalTokens === 0}
                  onPress={() => void exportReport('csv')}
                >
                  {t.exportCsv}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  icon="file-text"
                  tooltip={t.exportMdTooltip}
                  disabled={!snap || view.summary.totalTokens === 0}
                  onPress={() => void exportReport('md')}
                >
                  {t.exportMd}
                </Button>
              </Row>
            </Row>
            <Table
              label={t.tableLabel}
              columns={dailyColumns}
              rows={dailyRows}
              maxHeight="md"
              emptyText={t.emptyTable}
            />
          </Stack>
        </Stack>
      ) : null}
    </Stack>
  )
}
