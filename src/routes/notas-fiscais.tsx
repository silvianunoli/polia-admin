import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { SkeletonBloco } from "@/components/Skeleton";
import { useConfirmacao } from "@/components/crm/Confirmar";
import {
  btnOutline,
  btnPrimary,
  cardClass,
  formatarReais,
  inputClass,
  tdClass,
  tdMuted,
  thClass,
} from "@/lib/crm-ui";
import {
  listarNotas,
  marcarCancelada,
  marcarEmitida,
  type Nota,
  type StatusNota,
} from "@/lib/notas-fiscais.functions";

export const Route = createFileRoute("/notas-fiscais")({
  head: () => ({ meta: [{ title: "Notas fiscais · Pólia" }] }),
  component: NotasFiscais,
});

const SITUACAO: Record<StatusNota, string> = {
  pendente: "Pra emitir",
  a_cancelar: "Pra cancelar",
  emitida: "Emitida",
  cancelada: "Cancelada",
};

// O que pede ação vem primeiro.
const ORDEM: Record<StatusNota, number> = { a_cancelar: 0, pendente: 1, emitida: 2, cancelada: 3 };

function dia(iso: string | null): string {
  if (!iso) return "";
  // Data pura (AAAA-MM-DD) não passa por fuso.
  if (iso.length === 10) return iso.split("-").reverse().join("/");
  return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function mensagem(e: unknown): string {
  return e instanceof Error ? e.message : "Não consegui salvar.";
}

function NotasFiscais() {
  const [notas, setNotas] = useState<Nota[] | null>(null);
  const [erro, setErro] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    try {
      const lista = await listarNotas();
      setNotas([...lista].sort((a, b) => ORDEM[a.status] - ORDEM[b.status]));
    } catch (e) {
      setNotas([]);
      setErro(mensagem(e));
    }
  }, []);

  useEffect(() => {
    void carregar();
  }, [carregar]);

  const abertas = (notas ?? []).filter((n) => n.status === "pendente" || n.status === "a_cancelar");

  return (
    <>
      <h1 className="font-cabinet mb-1 text-[40px] text-[var(--ink)]">Notas fiscais</h1>
      <p className="mb-6 max-w-[70ch] font-sans text-[14px] text-[var(--muted)]">
        Emita na{" "}
        <a
          href="https://app.contaja.com.br/notas-fiscais"
          target="_blank"
          rel="noreferrer"
          className="text-[var(--secondary-text)] underline"
        >
          Contajá
        </a>{" "}
        com os dados do e-mail e marque aqui o número da NFS-e.{" "}
        {notas ? `${abertas.length} em aberto.` : ""}
      </p>

      {erro && (
        <div
          role="alert"
          className="mb-6 rounded-xl border border-[var(--danger)]/25 bg-[var(--danger-soft)] p-4"
        >
          <p className="font-sans text-[13px] text-[var(--danger)]">{erro}</p>
        </div>
      )}

      <div className={`${cardClass} overflow-x-auto`}>
        <table className="w-full min-w-[720px]">
          <thead>
            <tr className="border-b border-[var(--line)]">
              {["Pago em", "Cliente", "Valor", "Situação", "Ação"].map((h) => (
                <th key={h} className={thClass}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {notas === null && (
              <tr>
                <td colSpan={5} className="px-5 py-4">
                  <SkeletonBloco className="h-5" />
                </td>
              </tr>
            )}
            {notas?.length === 0 && !erro && (
              <tr>
                <td colSpan={5} className={tdMuted}>
                  Nenhuma nota na fila. Ela enche quando um pagamento é confirmado.
                </td>
              </tr>
            )}
            {notas?.map((n) => (
              <tr key={n.id} className="border-b border-[var(--line)] last:border-0">
                <td className={tdClass}>{dia(n.pagoEm)}</td>
                <td className={tdClass}>
                  {n.linkStripe ? (
                    <a
                      href={n.linkStripe}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[var(--secondary-text)] underline"
                    >
                      {n.nome ?? "Ver no Stripe"}
                    </a>
                  ) : (
                    "Sem cadastro no Stripe"
                  )}
                </td>
                <td className={tdClass}>{formatarReais(n.valorCentavos / 100)}</td>
                <td className={tdClass}>
                  {SITUACAO[n.status]}
                  {n.numeroNota ? ` (nº ${n.numeroNota})` : ""}
                  {n.status === "pendente" && n.avisarEm ? (
                    <span className="block text-[12px] text-[var(--muted)]">
                      e-mail em {dia(n.avisarEm)}
                    </span>
                  ) : null}
                </td>
                <td className="px-5 py-3">
                  <Acao nota={n} aoSalvar={carregar} aoFalhar={setErro} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Acao({
  nota,
  aoSalvar,
  aoFalhar,
}: {
  nota: Nota;
  aoSalvar: () => Promise<void>;
  aoFalhar: (m: string | null) => void;
}) {
  const [numero, setNumero] = useState("");
  const [salvando, setSalvando] = useState(false);
  const { confirmar, dialogo } = useConfirmacao();

  async function salvar(acao: () => Promise<unknown>) {
    setSalvando(true);
    aoFalhar(null);
    try {
      await acao();
    } catch (e) {
      aoFalhar(mensagem(e));
    }
    await aoSalvar();
    setSalvando(false);
  }

  function emitida(e: FormEvent) {
    e.preventDefault();
    void salvar(() => marcarEmitida({ data: { id: nota.id, numero } }));
  }

  async function cancelada() {
    const ok = await confirmar({
      titulo: "Marcar como cancelada?",
      descricao: "Só depois de cancelar a NFS-e na Contajá.",
      rotuloConfirmar: "Marcar como cancelada",
    });
    if (ok) void salvar(() => marcarCancelada({ data: { id: nota.id } }));
  }

  if (nota.status === "pendente") {
    return (
      <form onSubmit={emitida} className="flex items-center gap-2">
        <input
          value={numero}
          onChange={(e) => setNumero(e.target.value.replace(/\D/g, ""))}
          inputMode="numeric"
          required
          maxLength={15}
          aria-label={`Número da NFS-e de ${nota.nome ?? dia(nota.pagoEm)}`}
          placeholder="Nº da NFS-e"
          className={`${inputClass} max-w-[140px]`}
        />
        <button type="submit" disabled={salvando} className={btnPrimary}>
          {salvando ? "Salvando…" : "Marcar emitida"}
        </button>
      </form>
    );
  }
  if (nota.status === "a_cancelar") {
    return (
      <>
        <button type="button" disabled={salvando} onClick={cancelada} className={btnOutline}>
          {salvando ? "Salvando…" : "Já cancelei"}
        </button>
        {dialogo}
      </>
    );
  }
  return null;
}
