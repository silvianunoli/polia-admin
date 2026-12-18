import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { logAcaoAdminServer } from "@/lib/audit-log.server";

// Tela /notas-fiscais (PAY-66, 17/12/2026): a fila que o stripe-webhook do
// polia-app preenche. A nota é emitida à mão na Contajá; aqui só se marca o que
// já foi feito. notas_fiscais não tem policy: leitura e escrita só por aqui.

export type StatusNota = "pendente" | "emitida" | "cancelada" | "a_cancelar";

export interface Nota {
  id: string;
  status: StatusNota;
  valorCentavos: number;
  pagoEm: string | null;
  avisarEm: string | null;
  numeroNota: string | null;
  nome: string | null;
  linkStripe: string | null;
}

interface LinhaBanco {
  id: string;
  status: StatusNota;
  valor_centavos: number;
  pago_em: string | null;
  avisar_em: string | null;
  numero_nota: string | null;
  stripe_customer_id: string | null;
  criado_em: string;
}

async function assertAdmin(userId: string) {
  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("is_admin")
    .eq("id", userId)
    .maybeSingle();
  if (!profile?.is_admin) throw new Error("Forbidden");
}

// O nome sai de assinaturas -> profiles na hora da leitura; a fila não guarda
// dado pessoal. Sem o nome, a tela ainda funciona pelo link do Stripe.
async function nomesPorCliente(clientes: string[]): Promise<Map<string, string>> {
  const nomes = new Map<string, string>();
  if (clientes.length === 0) return nomes;
  const { data: assinaturas } = await supabaseAdmin
    .from("assinaturas")
    .select("stripe_customer_id, user_id")
    .in("stripe_customer_id", clientes);
  const ids = (assinaturas ?? []).map((a) => a.user_id as string);
  if (ids.length === 0) return nomes;
  const { data: perfis } = await supabaseAdmin
    .from("profiles")
    .select("id, full_name")
    .in("id", ids);
  const porId = new Map((perfis ?? []).map((p) => [p.id as string, p.full_name as string | null]));
  for (const a of assinaturas ?? []) {
    const nome = porId.get(a.user_id as string);
    if (nome) nomes.set(a.stripe_customer_id as string, nome);
  }
  return nomes;
}

export const listarNotas = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<Nota[]> => {
    await assertAdmin(context.userId);
    const { data, error } = await supabaseAdmin
      .from("notas_fiscais")
      .select(
        "id, status, valor_centavos, pago_em, avisar_em, numero_nota, stripe_customer_id, criado_em",
      )
      .order("criado_em", { ascending: false })
      .limit(200);
    if (error) throw new Error("Não consegui ler a fila de notas.");
    const linhas = (data ?? []) as LinhaBanco[];
    const nomes = await nomesPorCliente([
      ...new Set(linhas.flatMap((l) => (l.stripe_customer_id ? [l.stripe_customer_id] : []))),
    ]);
    return linhas.map((l) => ({
      id: l.id,
      status: l.status,
      valorCentavos: l.valor_centavos,
      pagoEm: l.pago_em ?? l.criado_em,
      avisarEm: l.avisar_em,
      numeroNota: l.numero_nota,
      nome: l.stripe_customer_id ? (nomes.get(l.stripe_customer_id) ?? null) : null,
      linkStripe: l.stripe_customer_id
        ? `https://dashboard.stripe.com/customers/${encodeURIComponent(l.stripe_customer_id)}`
        : null,
    }));
  });

// A troca só vale se a linha ainda estiver no estado esperado: um reembolso que
// chegou com a tela aberta não é sobrescrito.
async function trocarStatus(
  id: string,
  de: StatusNota,
  campos: Record<string, unknown>,
): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("notas_fiscais")
    .update({ ...campos, atualizado_em: new Date().toISOString() })
    .eq("id", id)
    .eq("status", de)
    .select("id");
  if (error) throw new Error("Não consegui salvar.");
  if (!data?.length) throw new Error("A nota mudou de situação. Recarregue a página.");
}

const emitidaInput = z.object({
  id: z.string().uuid(),
  numero: z
    .string()
    .trim()
    .regex(/^\d{1,15}$/, "Número da NFS-e: só dígitos."),
});

export const marcarEmitida = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => emitidaInput.parse(input))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    await trocarStatus(data.id, "pendente", {
      status: "emitida",
      numero_nota: data.numero,
      emitida_em: new Date().toISOString(),
    });
    await logAcaoAdminServer(context.userId, "nota_fiscal_emitida", data.id, {
      numero: data.numero,
    });
  });

export const marcarCancelada = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ id: z.string().uuid() }).parse(input))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    await trocarStatus(data.id, "a_cancelar", {
      status: "cancelada",
      cancelada_em: new Date().toISOString(),
    });
    await logAcaoAdminServer(context.userId, "nota_fiscal_cancelada", data.id);
  });
