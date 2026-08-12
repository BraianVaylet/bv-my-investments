import type { FastifyInstance } from 'fastify';
import { round2, UNIT_EPS } from '../../core/money';
import { getSettings } from '../../models/settings.model';
import { SignalRule, type SignalRuleDoc } from '../../models/signalRule.model';
import { convert, loadPortfolio, type PortfolioData, type RawPosition } from '../portfolio/service';

interface Signal {
  kind: 'buy' | 'sell' | 'near-52w-low' | 'near-52w-high' | 'daily-move' | 'custom';
  nature?: 'buy' | 'sell';
  ruleName?: string;
  description?: string;
  assetId: string;
  ticker: string;
  message: string;
  value?: number;
}

/**
 * Evalúa las reglas de señal configurables sobre las posiciones cargadas.
 * - percent: rendimiento no realizado vs PPC (%) — requiere posición con PPC
 *   y cotización en la misma moneda de operación.
 * - price: precio actual comparado en la moneda de la regla (convierte con FX).
 * - avg-buy-price / avg-sell-price: precio actual vs PPC / PPV de la posición,
 *   con un margen % configurable (value = 0 → cruce exacto). Requiere cotización
 *   en la moneda de operación: los promedios están en esa moneda y convertir
 *   uno solo de los dos lados daría una comparación falsa.
 */
function evaluateRules(rules: (SignalRuleDoc & { id: string })[], data: PortfolioData): Signal[] {
  const signals: Signal[] = [];
  const fxValue = data.fx?.value ?? null;
  const open = data.raw.filter((r) => r.state.units > UNIT_EPS && r.quote);

  const evaluateAvgPrice = (rule: SignalRuleDoc & { id: string }, r: RawPosition) => {
    const quote = r.quote!;
    if (quote.currency !== r.opCurrencyCode) return;
    const isBuyRef = rule.thresholdType === 'avg-buy-price';
    const reference = isBuyRef ? r.state.avgCost : r.state.avgSellPrice;
    if (!reference || reference <= 0) return; // sin PPC/PPV no hay con qué comparar
    const margin = Math.abs(rule.value);
    const threshold =
      rule.direction === 'above' ? reference * (1 + margin / 100) : reference * (1 - margin / 100);
    const fired = rule.direction === 'above' ? quote.price > threshold : quote.price < threshold;
    if (!fired) return;
    const refLabel = isBuyRef ? 'PPC' : 'PPV';
    const dirLabel = rule.direction === 'above' ? 'supera' : 'está debajo de';
    const marginLabel = margin > 0 ? ` +${round2(margin)}%` : '';
    const diffPct = ((quote.price - reference) / reference) * 100;
    signals.push({
      kind: 'custom',
      nature: rule.nature,
      ruleName: rule.name,
      description: rule.description ?? undefined,
      assetId: r.asset.id,
      ticker: r.asset.ticker,
      value: round2(diffPct),
      message: `Precio ${round2(quote.price)} ${quote.currency} ${dirLabel} el ${refLabel} ${round2(reference)}${marginLabel} (${diffPct > 0 ? '+' : ''}${round2(diffPct)}%)`,
    });
  };

  const evaluate = (rule: SignalRuleDoc & { id: string }, r: RawPosition) => {
    if (rule.thresholdType === 'avg-buy-price' || rule.thresholdType === 'avg-sell-price') {
      evaluateAvgPrice(rule, r);
      return;
    }
    const quote = r.quote!;
    let current: number | null;
    let unit: string;
    if (rule.thresholdType === 'percent') {
      if (r.state.avgCost <= 0 || quote.currency !== r.opCurrencyCode) return;
      current = ((quote.price - r.state.avgCost) / r.state.avgCost) * 100;
      unit = '%';
    } else {
      current = convert(quote.price, quote.currency, rule.currency ?? 'ARS', fxValue);
      unit = ` ${rule.currency ?? 'ARS'}`;
    }
    if (current === null) return;
    const fired = rule.direction === 'above' ? current > rule.value : current < rule.value;
    if (!fired) return;
    signals.push({
      kind: 'custom',
      nature: rule.nature,
      ruleName: rule.name,
      description: rule.description ?? undefined,
      assetId: r.asset.id,
      ticker: r.asset.ticker,
      value: round2(current),
      message:
        rule.thresholdType === 'percent'
          ? `Rendimiento ${round2(current)}% ${rule.direction === 'above' ? 'supera' : 'debajo de'} ${rule.value}%`
          : `Precio ${round2(current)}${unit} ${rule.direction === 'above' ? 'supera' : 'debajo de'} ${rule.value}${unit}`,
    });
  };

  // Las reglas contra el PPV también aplican a posiciones cerradas: el caso típico
  // es "volver a comprar si baja del precio al que vendí".
  const closedWithSales = data.raw.filter(
    (r) => r.state.units <= UNIT_EPS && r.state.avgSellPrice > 0 && r.quote,
  );

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const candidates =
      rule.thresholdType === 'avg-sell-price' ? [...open, ...closedWithSales] : open;
    if (rule.scope === 'asset') {
      const target = candidates.find((r) => r.asset.id === String(rule.assetId));
      if (target) evaluate(rule, target);
    } else {
      for (const r of candidates) evaluate(rule, r);
    }
  }
  return signals;
}

/**
 * RF-8: señales informativas (sin recomendación financiera).
 * Comparaciones precio vs PPC en la misma moneda: si difieren, se omite la señal
 * (mejor silencio que una señal falsa por moneda cruzada).
 */
export async function signalsRoutes(app: FastifyInstance) {
  app.get('/signals', async () => {
    const settings = await getSettings();
    const rules = await SignalRule.find({ enabled: true });
    const data = await loadPortfolio({
      quoteClosedWithSales: rules.some((r) => r.thresholdType === 'avg-sell-price'),
    });
    const signals: Signal[] = evaluateRules(rules as any, data);

    for (const r of data.raw) {
      if (r.state.units <= UNIT_EPS || !r.quote) continue;
      const { asset, state, quote } = r;
      const base = { assetId: asset.id as string, ticker: asset.ticker as string };
      const sameCurrency = quote.currency === r.opCurrencyCode;

      // RF-8.1: comprar si precio actual < PPC
      if (
        settings.buySignalEnabled &&
        sameCurrency &&
        state.avgCost > 0 &&
        quote.price < state.avgCost
      ) {
        const pct = ((state.avgCost - quote.price) / state.avgCost) * 100;
        signals.push({
          ...base,
          kind: 'buy',
          value: round2(pct),
          message: `Precio ${round2(pct)}% debajo de tu PPC`,
        });
      }

      // RF-8.2: vender si rendimiento no realizado > umbral
      if (settings.sellSignalEnabled && sameCurrency && state.avgCost > 0) {
        const pct = ((quote.price - state.avgCost) / state.avgCost) * 100;
        if (pct > settings.sellSignalPct) {
          signals.push({
            ...base,
            kind: 'sell',
            value: round2(pct),
            message: `Rendimiento no realizado +${round2(pct)}% (umbral ${settings.sellSignalPct}%)`,
          });
        }
      }

      // RF-8.3: cercanía a extremos de 52 semanas
      if (settings.near52wEnabled && quote.low52 && quote.low52 > 0) {
        const pct = ((quote.price - quote.low52) / quote.low52) * 100;
        if (pct >= 0 && pct <= settings.near52wPct) {
          signals.push({
            ...base,
            kind: 'near-52w-low',
            value: round2(pct),
            message: `A ${round2(pct)}% del mínimo de 52 semanas`,
          });
        }
      }
      if (settings.near52wEnabled && quote.high52 && quote.high52 > 0) {
        const pct = ((quote.high52 - quote.price) / quote.high52) * 100;
        if (pct >= 0 && pct <= settings.near52wPct) {
          signals.push({
            ...base,
            kind: 'near-52w-high',
            value: round2(pct),
            message: `A ${round2(pct)}% del máximo de 52 semanas`,
          });
        }
      }

      // RF-8.3: variación diaria fuerte
      if (
        settings.dailyMoveEnabled &&
        quote.changePct !== undefined &&
        Math.abs(quote.changePct) >= settings.dailyMovePct
      ) {
        signals.push({
          ...base,
          kind: 'daily-move',
          value: round2(quote.changePct),
          message: `Variación diaria ${quote.changePct > 0 ? '+' : ''}${round2(quote.changePct)}%`,
        });
      }
    }

    return signals;
  });
}
