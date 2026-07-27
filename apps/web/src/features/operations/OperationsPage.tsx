import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Minus, Pencil, Plus, Trash2, TrendingDown, TrendingUp } from 'lucide-react';
import { useState } from 'react';
import type { AssetDTO, MasterDTO, OperationDTO, PaginatedDTO } from '@bv/shared';
import { api, ApiError } from '../../lib/api';
import { fmtDate, fmtMoney, fmtPct, fmtUnits } from '../../lib/format';
import { PageHeader } from '../../components/Layout';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  IconButton,
  ListSkeleton,
  Modal,
  Select,
  SignedAmount,
} from '../../components/ui';
import { OperationFormModal } from './OperationForm';

interface Filters {
  type?: 'buy' | 'sell';
  assetId?: string;
  platformId?: string;
}

/**
 * Resultado de una operación:
 *  - venta: realizado (derivado por replay en el BE, RB-06)
 *  - compra de posición abierta: no realizado contra la cotización vigente
 * Si no hay dato, se explica el motivo en vez de mostrar un número inventado.
 */
function OperationResult({ op }: { op: OperationDTO }) {
  const isSell = op.type === 'sell';
  const value = isSell ? op.realized : op.unrealized;
  const pct = isSell ? op.realizedPct : op.unrealizedPct;

  if (value === undefined) {
    const hint = isSell
      ? 'Resultado no disponible'
      : op.unrealizedMissing === 'closed'
        ? 'Posición cerrada'
        : 'Sin cotización';
    return (
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
        <span className="flex items-center gap-1.5 text-xs text-muted">
          <Minus size={14} aria-hidden="true" />
          {hint}
        </span>
      </div>
    );
  }

  const Icon = value > 0 ? TrendingUp : value < 0 ? TrendingDown : Minus;
  const outcome = value > 0 ? 'Ganancia' : value < 0 ? 'Pérdida' : 'Sin cambio';
  const label = value === 0 ? outcome : `${outcome} ${isSell ? 'realizada' : 'no realizada'}`;

  return (
    <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
        <SignedAmount value={value}>
          <Icon size={14} aria-hidden="true" />
        </SignedAmount>
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 text-right">
        <SignedAmount value={value}>{fmtMoney(value, op.currencyCode)}</SignedAmount>
        {pct !== undefined && <span className="ml-1.5 text-xs text-muted">{fmtPct(pct)}</span>}
      </span>
    </div>
  );
}

export function OperationsPage() {
  const qc = useQueryClient();
  const [filters, setFilters] = useState<Filters>({});
  const [page, setPage] = useState(1);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<OperationDTO | null>(null);
  const [deleting, setDeleting] = useState<OperationDTO | null>(null);

  const params = new URLSearchParams({ page: String(page), limit: '20' });
  if (filters.type) params.set('type', filters.type);
  if (filters.assetId) params.set('assetId', filters.assetId);
  if (filters.platformId) params.set('platformId', filters.platformId);

  const query = useQuery({
    queryKey: ['operations', filters, page],
    queryFn: () => api.get<PaginatedDTO<OperationDTO>>(`/operations?${params}`),
  });
  const assets = useQuery({
    queryKey: ['assets'],
    queryFn: () => api.get<AssetDTO[]>('/assets?includeArchived=true'),
  });
  const platforms = useQuery({
    queryKey: ['platforms'],
    queryFn: () => api.get<MasterDTO[]>('/platforms?includeArchived=true'),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/operations/${id}`),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['operations'] });
      void qc.invalidateQueries({ queryKey: ['portfolio'] });
      void qc.invalidateQueries({ queryKey: ['stats'] });
    },
  });

  const totalPages = query.data ? Math.max(1, Math.ceil(query.data.total / query.data.limit)) : 1;

  const setFilter = (patch: Filters) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };

  return (
    <div>
      <PageHeader title="Operaciones" />

      <div className="mb-4 grid grid-cols-3 gap-2">
        <Select
          value={filters.type ?? ''}
          onChange={(e) => setFilter({ type: (e.target.value || undefined) as Filters['type'] })}
        >
          <option value="">Todas</option>
          <option value="buy">Compras</option>
          <option value="sell">Ventas</option>
        </Select>
        <Select
          value={filters.assetId ?? ''}
          onChange={(e) => setFilter({ assetId: e.target.value || undefined })}
        >
          <option value="">Activo</option>
          {(assets.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.ticker}
            </option>
          ))}
        </Select>
        <Select
          value={filters.platformId ?? ''}
          onChange={(e) => setFilter({ platformId: e.target.value || undefined })}
        >
          <option value="">Plataforma</option>
          {(platforms.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </div>

      {query.isLoading && <ListSkeleton rows={5} />}
      {query.isError && <ErrorState onRetry={() => query.refetch()} />}
      {query.data && query.data.items.length === 0 && (
        <EmptyState
          title="Sin operaciones"
          hint="Registrá tu primera compra con el botón +"
          action={<Button onClick={() => setFormOpen(true)}>Nueva operación</Button>}
        />
      )}

      {query.data && query.data.items.length > 0 && (
        <div className="space-y-2">
          {query.data.items.map((op) => (
            <Card key={op.id} className="py-3">
              {/* Identidad de la operación + acciones */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{op.assetTicker}</span>
                    <Badge tone={op.type === 'buy' ? 'ok' : 'danger'}>
                      {op.type === 'buy' ? 'Compra' : 'Venta'}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">
                    {fmtDate(op.date)} · {op.platformEmoji ? `${op.platformEmoji} ` : ''}
                    {op.platformName}
                    {op.createdByName ? ` · ${op.createdByName}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0">
                  <IconButton
                    label="Editar operación"
                    tone="primary"
                    onClick={() => {
                      setEditing(op);
                      setFormOpen(true);
                    }}
                  >
                    <Pencil size={15} />
                  </IconButton>
                  <IconButton
                    label="Borrar operación"
                    tone="danger"
                    onClick={() => setDeleting(op)}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                </div>
              </div>

              {/* Números de la operación: lo pactado a la izquierda, el total a la derecha */}
              <div className="mt-2 flex items-baseline justify-between gap-2">
                <span className="truncate text-xs tabular-nums text-muted">
                  {fmtUnits(op.units)} × {fmtMoney(op.unitPrice, op.currencyCode)}
                  {op.currentPrice !== undefined && (
                    <> · hoy {fmtMoney(op.currentPrice, op.currencyCode)}</>
                  )}
                </span>
                <span className="shrink-0 font-semibold tabular-nums">
                  {fmtMoney(op.total, op.currencyCode)}
                </span>
              </div>

              {/* Ganancia / pérdida */}
              <OperationResult op={op} />

              {op.quoteStale && (
                <p className="mt-1 text-right text-[11px] text-muted">Cotización desactualizada</p>
              )}
              {op.notes && <p className="mt-2 text-xs italic text-muted">{op.notes}</p>}
            </Card>
          ))}

          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-4 pt-2 text-sm">
              <Button
                variant="secondary"
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
              >
                Anterior
              </Button>
              <span className="text-muted">
                {page} / {totalPages}
              </span>
              <Button
                variant="secondary"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                Siguiente
              </Button>
            </div>
          )}
        </div>
      )}

      {/* FAB (doc 01 §9) */}
      <button
        onClick={() => {
          setEditing(null);
          setFormOpen(true);
        }}
        aria-label="Nueva operación"
        className="fixed bottom-20 right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-primary text-on-primary shadow-lg transition-colors hover:bg-primary-strong"
      >
        <Plus size={26} />
      </button>

      <OperationFormModal
        open={formOpen}
        onClose={() => {
          setFormOpen(false);
          setEditing(null);
        }}
        editing={editing}
      />

      <Modal open={Boolean(deleting)} onClose={() => setDeleting(null)} title="Borrar operación">
        <p className="text-sm text-muted">
          ¿Borrar la {deleting?.type === 'buy' ? 'compra' : 'venta'} de {deleting?.assetTicker} del{' '}
          {deleting ? fmtDate(deleting.date) : ''}? Todo lo derivado se recalcula.
        </p>
        {remove.error && (
          <p className="mt-2 text-sm text-danger">
            {remove.error instanceof ApiError ? remove.error.message : 'No se pudo borrar'}
          </p>
        )}
        <div className="mt-4 flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => setDeleting(null)}>
            Cancelar
          </Button>
          <Button
            variant="danger"
            className="flex-1"
            disabled={remove.isPending}
            onClick={() => deleting && remove.mutate(deleting.id)}
          >
            {remove.isPending ? 'Borrando…' : 'Borrar'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
