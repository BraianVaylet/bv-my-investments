import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { operationCreateSchema, operationFiltersSchema, operationUpdateSchema } from '@bv/shared';
import { AppError } from '../../core/errors';
import { UNIT_EPS } from '../../core/money';
import {
  replay,
  validateOps,
  type CorporateEventInput,
  type ReplayOp,
  type SellEvent,
} from '../../core/position';
import { loadCorporateEvents } from '../corporate-events/routes';
import { Asset } from '../../models/asset.model';
import { Operation } from '../../models/operation.model';
import { getSettings } from '../../models/settings.model';
import { convert } from '../portfolio/service';
import { getFx } from '../quotes/fx';
import { getQuotes, toProviderAsset } from '../quotes/service';
import { toOperationDTO, type BuyMark } from './dto';

/** Trae las operaciones de un activo como input del motor de cálculo. */
async function loadReplayOps(assetId: string): Promise<ReplayOp[]> {
  const docs = await Operation.find({ assetId }).select(
    'type units unitPrice date createdAt platformId',
  );
  return docs.map((d) => ({
    id: d.id,
    type: d.type,
    units: d.units,
    unitPrice: d.unitPrice,
    date: d.date,
    createdAt: d.createdAt,
  }));
}

/**
 * RB-02 sobre el set resultante: simula el alta/edición/borrado y valida por replay.
 * `statusCode`: 422 para alta/edición, 409 para borrado (doc 02 §5).
 */
function assertValidSet(ops: ReplayOp[], events: CorporateEventInput[], statusCode: 422 | 409) {
  const err = validateOps(ops, events);
  if (err) {
    throw new AppError(
      statusCode,
      statusCode === 409 ? 'BREAKS_HISTORY' : 'INSUFFICIENT_UNITS',
      statusCode === 409
        ? `No se puede: dejaría ventas posteriores sin respaldo. ${err.message}`
        : err.message,
    );
  }
}

/**
 * v1: todas las operaciones de un activo deben compartir moneda mientras haya
 * historia (el replay corre en la moneda de operación, doc 02 §3).
 */
async function assertCurrencyConsistent(assetId: string, currencyId: string, excludeOpId?: string) {
  const filter: Record<string, unknown> = { assetId };
  if (excludeOpId) filter._id = { $ne: excludeOpId };
  const other = await Operation.findOne(filter).select('currencyId');
  if (other && String(other.currencyId) !== currencyId) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'El activo ya tiene operaciones en otra moneda. Todas las operaciones de un activo deben usar la misma moneda.',
    );
  }
}

const assetIdOf = (doc: any): string => String(doc.assetId?._id ?? doc.assetId);

/**
 * Resultado por operación para el listado:
 *  - ventas: realizado derivado por replay del activo (RB-06)
 *  - compras de posiciones abiertas: no realizado de esa compra puntual,
 *    (cotización vigente − precio pagado) × unidades, en la moneda de la operación
 *
 * Todo lo que falte (set inconsistente, cotización, FX) degrada a "sin dato";
 * el listado nunca se rompe por esto.
 */
async function deriveResults(docs: any[]) {
  const sellEventByOp = new Map<string, SellEvent>();
  const buyMarkByOp = new Map<string, BuyMark>();

  const openAssetIds = new Set<string>();
  const closedAssetIds = new Set<string>();
  for (const assetId of new Set(docs.map(assetIdOf))) {
    try {
      const state = replay(await loadReplayOps(assetId), await loadCorporateEvents(assetId));
      for (const ev of state.sellEvents) sellEventByOp.set(ev.opId, ev);
      (state.units > UNIT_EPS ? openAssetIds : closedAssetIds).add(assetId);
    } catch {
      // set inconsistente: se omite el resultado, no se rompe el listado
    }
  }

  const buys = docs.filter((d) => d.type === 'buy');
  if (buys.length === 0) return { sellEventByOp, buyMarkByOp };

  // El no realizado solo tiene sentido sobre lo que todavía se tiene en cartera.
  for (const doc of buys.filter((d) => closedAssetIds.has(assetIdOf(d)))) {
    buyMarkByOp.set(doc.id, { kind: 'missing', reason: 'closed' });
  }
  const openBuys = buys.filter((d) => openAssetIds.has(assetIdOf(d)));
  if (openBuys.length === 0) return { sellEventByOp, buyMarkByOp };

  const assets = await Asset.find({ _id: { $in: [...openAssetIds] } }).populate([
    'instrumentTypeId',
    'quoteCurrencyId',
  ]);
  const [quotes, fx] = await Promise.all([
    getQuotes(assets.map((a) => toProviderAsset(a))),
    getSettings().then((s) => getFx(s.fxKind)),
  ]);

  for (const doc of openBuys) {
    const quote = quotes.get(assetIdOf(doc));
    const opCurrency =
      typeof doc.currencyId === 'object' && doc.currencyId ? doc.currencyId.code : undefined;
    const currentPrice =
      quote && (opCurrency === 'ARS' || opCurrency === 'USD')
        ? convert(quote.price, quote.currency, opCurrency, fx?.value ?? null)
        : null;
    buyMarkByOp.set(
      doc.id,
      currentPrice === null || !quote
        ? { kind: 'missing', reason: 'no-quote' }
        : { kind: 'quote', currentPrice, stale: quote.stale },
    );
  }

  return { sellEventByOp, buyMarkByOp };
}

export async function operationsRoutes(app: FastifyInstance) {
  app.get('/operations', async (request) => {
    const q = operationFiltersSchema.parse(request.query);
    const filter: Record<string, unknown> = {};
    if (q.type) filter.type = q.type;
    if (q.assetId) filter.assetId = q.assetId;
    if (q.platformId) filter.platformId = q.platformId;
    if (q.from || q.to) {
      filter.date = {
        ...(q.from ? { $gte: q.from } : {}),
        ...(q.to ? { $lte: q.to } : {}),
      };
    }

    const [docs, total] = await Promise.all([
      Operation.find(filter)
        .populate(['assetId', 'platformId', 'currencyId', 'createdBy'])
        .sort({ date: -1, createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit),
      Operation.countDocuments(filter),
    ]);

    const { sellEventByOp, buyMarkByOp } = await deriveResults(docs);

    return {
      items: docs.map((d) =>
        toOperationDTO(d, undefined, sellEventByOp.get(d.id), buyMarkByOp.get(d.id)),
      ),
      page: q.page,
      limit: q.limit,
      total,
    };
  });

  app.post('/operations', async (request, reply) => {
    const body = operationCreateSchema.parse(request.body);
    const asset = await Asset.findById(body.assetId);
    if (!asset) throw new AppError(404, 'NOT_FOUND', 'Activo no encontrado');
    await assertCurrencyConsistent(body.assetId, body.currencyId);

    const existing = await loadReplayOps(body.assetId);
    existing.push({
      id: 'new',
      type: body.type,
      units: body.units,
      unitPrice: body.unitPrice,
      date: body.date,
      createdAt: new Date(),
    });
    assertValidSet(existing, await loadCorporateEvents(body.assetId), 422);

    const doc = await Operation.create({ ...body, createdBy: request.user!.id });
    await doc.populate(['assetId', 'platformId', 'currencyId', 'createdBy']);
    return reply.status(201).send(toOperationDTO(doc));
  });

  app.put('/operations/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = operationUpdateSchema.parse(request.body);
    const doc = await Operation.findById(id);
    if (!doc) throw new AppError(404, 'NOT_FOUND', 'Operación no encontrada');

    const targetAssetId = body.assetId ?? String(doc.assetId);
    const targetCurrencyId = body.currencyId ?? String(doc.currencyId);
    if (body.assetId && !(await Asset.findById(body.assetId))) {
      throw new AppError(404, 'NOT_FOUND', 'Activo no encontrado');
    }
    await assertCurrencyConsistent(targetAssetId, targetCurrencyId, id);

    const edited: ReplayOp = {
      id,
      type: body.type ?? doc.type,
      units: body.units ?? doc.units,
      unitPrice: body.unitPrice ?? doc.unitPrice,
      date: body.date ?? doc.date,
      createdAt: doc.createdAt,
    };

    const targetEvents = await loadCorporateEvents(targetAssetId);
    if (targetAssetId !== String(doc.assetId)) {
      // cambió de activo: validar el viejo sin la op y el nuevo con la op
      const oldSet = (await loadReplayOps(String(doc.assetId))).filter((o) => o.id !== id);
      assertValidSet(oldSet, await loadCorporateEvents(String(doc.assetId)), 422);
      const newSet = await loadReplayOps(targetAssetId);
      newSet.push(edited);
      assertValidSet(newSet, targetEvents, 422);
    } else {
      const set = (await loadReplayOps(targetAssetId)).filter((o) => o.id !== id);
      set.push(edited);
      assertValidSet(set, targetEvents, 422);
    }

    Object.assign(doc, body);
    if (body.assetId) doc.assetId = new Types.ObjectId(body.assetId);
    if (body.platformId) doc.platformId = new Types.ObjectId(body.platformId);
    if (body.currencyId) doc.currencyId = new Types.ObjectId(body.currencyId);
    await doc.save();
    await doc.populate(['assetId', 'platformId', 'currencyId', 'createdBy']);
    return toOperationDTO(doc);
  });

  app.delete('/operations/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = await Operation.findById(id);
    if (!doc) throw new AppError(404, 'NOT_FOUND', 'Operación no encontrada');

    const remaining = (await loadReplayOps(String(doc.assetId))).filter((o) => o.id !== id);
    assertValidSet(remaining, await loadCorporateEvents(String(doc.assetId)), 409);

    await doc.deleteOne();
    return reply.status(204).send();
  });
}
