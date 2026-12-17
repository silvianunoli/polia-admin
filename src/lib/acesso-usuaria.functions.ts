import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { logAcaoAdminServer } from "@/lib/audit-log.server";
import { PLANOS_DA_CONTA, type PlanoDaConta } from "@/lib/planos-convite";
import { stripeClient } from "@/lib/stripe.functions";
import { testesAbertos } from "@/lib/teste-pro.server";

// CRM-10 (08/10/2026): mudar plano ou acesso de administradora de quem JÁ tem
// conta. Até aqui isso era feito à mão no banco, porque o convite só vale no
// nascimento da conta (ver atualizarAcessoDoConvite em convites.functions.ts).
//
// Usa supabaseAdmin (profiles.plano e is_admin não são editáveis pela própria
// usuária), então assertAdmin é a única trava e roda ANTES de qualquer leitura.
//
// Limite que a tela avisa: o webhook do Stripe também escreve profiles.plano.
// Quem tem assinatura e cancela volta pra 'cancelada' e a concessão daqui se
// perde. Mudar o plano aqui não mexe na cobrança.

const idInput = z.object({ userId: z.string().uuid() });

const acessoInput = idInput.extend({
  plano: z.enum(PLANOS_DA_CONTA.map((p) => p.valor) as [PlanoDaConta, ...PlanoDaConta[]]),
  is_admin: z.boolean(),
});

async function assertAdmin(userId: string) {
  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("is_admin")
    .eq("id", userId)
    .maybeSingle();
  if (!profile?.is_admin) throw new Error("Forbidden");
}

export interface AcessoDaUsuaria {
  /** E-mail do login (auth.users). null = login não achado. */
  email: string | null;
  plano: string | null;
  is_admin: boolean;
  /** Assinatura mais recente no Stripe. null = nunca assinou. */
  assinatura: { status: string; cancel_at_period_end: boolean } | null;
  /**
   * Fim do teste de 7 dias do Pro, se estiver aberto (GRW-66). Durante o teste
   * o plano é 'projete' sem assinatura; no fim o cron devolve pro Grátis.
   */
  testeProAte: string | null;
}

export const lerAcessoDaUsuaria = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => idInput.parse(input))
  .handler(async ({ context, data }): Promise<AcessoDaUsuaria> => {
    await assertAdmin(context.userId);

    const { data: perfil, error } = await supabaseAdmin
      .from("profiles")
      .select("plano, is_admin")
      .eq("id", data.userId)
      .maybeSingle();
    if (error) throw new Error("Falha ao ler o acesso dessa usuária.");
    if (!perfil) throw new Error("Não achei essa usuária.");

    const { data: assinatura } = await supabaseAdmin
      .from("assinaturas")
      .select("status, cancel_at_period_end")
      .eq("user_id", data.userId)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const login = await supabaseAdmin.auth.admin.getUserById(data.userId);
    const emTeste = await testesAbertos([data.userId]);

    const p = perfil as { plano: string | null; is_admin: boolean | null };
    const a = assinatura as { status: string; cancel_at_period_end: boolean | null } | null;
    return {
      email: login?.data?.user?.email ?? null,
      plano: p.plano,
      is_admin: Boolean(p.is_admin),
      assinatura: a
        ? { status: a.status, cancel_at_period_end: Boolean(a.cancel_at_period_end) }
        : null,
      testeProAte: emTeste.get(data.userId) ?? null,
    };
  });

export const atualizarAcessoDaUsuaria = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => acessoInput.parse(input))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);

    // Tirar o próprio admin trancaria quem está mexendo pra fora do office no
    // meio da ação. Se precisar, outra administradora faz.
    if (context.userId === data.userId && !data.is_admin) {
      throw new Error(
        "O seu próprio acesso de administradora não sai por aqui. Outra administradora pode tirar.",
      );
    }

    const { data: antes } = await supabaseAdmin
      .from("profiles")
      .select("plano, is_admin")
      .eq("id", data.userId)
      .maybeSingle();
    if (!antes) throw new Error("Não achei essa usuária.");
    const anterior = antes as { plano: string | null; is_admin: boolean | null };

    const { error } = await supabaseAdmin
      .from("profiles")
      .update({ plano: data.plano, is_admin: data.is_admin })
      .eq("id", data.userId);
    if (error) throw new Error("Falha ao mudar o acesso dessa usuária.");

    // Mexer em is_admin (dar ou tirar) tem ação própria no log, igual ao convite.
    const mexeuNoAdmin = Boolean(anterior.is_admin) !== data.is_admin;
    await logAcaoAdminServer(
      context.userId,
      mexeuNoAdmin ? "usuaria_acesso_admin" : "usuaria_acesso",
      `${data.userId} · plano ${data.plano}`,
      {
        antes: { plano: anterior.plano, is_admin: Boolean(anterior.is_admin) },
        depois: { plano: data.plano, is_admin: data.is_admin },
      },
    );
    return { ok: true };
  });

// Exclusão de cadastro pelo office (12/10/2026). Mesmas três etapas de
// excluirMinhaConta no polia-app, na mesma ordem e pelo mesmo motivo: cancela o
// Stripe ANTES (senão o cartão segue cobrando uma conta que não existe mais),
// depois apaga os dados com a mesma varredura do produto
// (excluir_dados_da_usuaria, migração 20261012120000 no polia-app) e só então o
// login. Irreversível: não existe lixeira.

// Status do Stripe em que a assinatura ainda está cobrando.
const STATUS_COBRANDO = new Set(["active", "trialing", "past_due"]);

// O log de auditoria guarda quem foi excluída sem guardar o e-mail inteiro de
// quem pediu pra ser esquecida: dá pra reconhecer, não dá pra reaproveitar.
export function mascararEmail(email: string | null | undefined): string {
  if (!email || !email.includes("@")) return "sem e-mail";
  const [nome, dominio] = email.split("@");
  return `${nome.slice(0, 3)}***@${dominio}`;
}

// Recusa esperada volta como valor, não como exceção: erro lançado em server
// function chega na tela dependendo do caminho de serialização, e foi assim que
// a recusa de conta admin apareceu como "erro" sem dizer qual (12/10/2026).
export type ResultadoExclusao =
  | { ok: true; assinaturaCancelada: boolean; error: null }
  | { ok: false; assinaturaCancelada: false; error: string };

function recusa(error: string): ResultadoExclusao {
  return { ok: false, assinaturaCancelada: false, error };
}

export const excluirCadastroDaUsuaria = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => idInput.parse(input))
  .handler(async ({ context, data }): Promise<ResultadoExclusao> => {
    await assertAdmin(context.userId);

    if (context.userId === data.userId) {
      return recusa("A sua própria conta não sai por aqui.");
    }

    const { data: perfil } = await supabaseAdmin
      .from("profiles")
      .select("is_admin, full_name")
      .eq("id", data.userId)
      .maybeSingle();
    const alvo = perfil as { is_admin: boolean | null; full_name: string | null } | null;
    if (!alvo) return recusa("Não achei essa usuária. Ela pode já ter sido excluída.");
    // Foi apagando a única admin que o office ficou sem dona em 15/09/2026.
    // Tirar o admin primeiro é um passo a mais de propósito.
    if (alvo.is_admin) {
      return recusa(
        'Essa conta é de administradora. Desmarque "Acesso de administradora" em Plano e acesso, salve e depois exclua.',
      );
    }

    const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(data.userId);
    const emailMascarado = mascararEmail(authUser?.user?.email);

    // 1) Stripe. Se não conseguir cancelar, para tudo antes de apagar qualquer coisa.
    const { data: assinatura } = await supabaseAdmin
      .from("assinaturas")
      .select("stripe_subscription_id, status")
      .eq("user_id", data.userId)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const sub = assinatura as { stripe_subscription_id: string | null; status: string } | null;
    let assinaturaCancelada = false;
    if (sub?.stripe_subscription_id && STATUS_COBRANDO.has(sub.status)) {
      try {
        await stripeClient().subscriptions.cancel(sub.stripe_subscription_id);
        assinaturaCancelada = true;
      } catch (err) {
        console.error("[Usuárias] Falha ao cancelar assinatura na exclusão:", err);
        return recusa(
          "Não consegui cancelar a assinatura dela no Stripe, então nada foi apagado. Cancele pelo painel do Stripe e tente de novo.",
        );
      }
    }

    // 2) Dados (perfil, planejamento, finanças, chamados, tudo com user_id).
    const { error: rpcError } = await supabaseAdmin.rpc(
      "excluir_dados_da_usuaria" as never,
      { alvo: data.userId } as never,
    );
    if (rpcError) {
      console.error("[Usuárias] Falha ao apagar dados:", rpcError);
      return recusa(
        assinaturaCancelada
          ? "A assinatura foi cancelada, mas os dados não saíram. Tente de novo: a exclusão retoma de onde parou."
          : "Não consegui apagar os dados dela. Nada foi apagado, tente de novo.",
      );
    }

    // 3) Login.
    const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(data.userId);
    if (authError) {
      console.error("[Usuárias] Dados apagados, mas o login ficou:", authError);
      await logAcaoAdminServer(context.userId, "usuaria_excluida_parcial", data.userId, {
        email: emailMascarado,
        etapa: "auth.admin.deleteUser",
        erro: authError.message,
      });
      return recusa(
        "Os dados dela foram apagados, mas o login ainda existe. Falta apagar em Authentication > Users no Supabase.",
      );
    }

    await logAcaoAdminServer(context.userId, "usuaria_excluida", data.userId, {
      email: emailMascarado,
      assinatura_cancelada: assinaturaCancelada,
    });
    return { ok: true, assinaturaCancelada, error: null };
  });

// E-mail de cada conta, pra lista de /crm/usuarias. O e-mail mora em
// auth.users, que o client não lê; profiles não tem cópia dele.
export const listarEmailsDasUsuarias = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<Record<string, string>> => {
    await assertAdmin(context.userId);

    const emails: Record<string, string> = {};
    const porPagina = 1000;
    for (let pagina = 1; pagina <= 50; pagina++) {
      const { data, error } = await supabaseAdmin.auth.admin.listUsers({
        page: pagina,
        perPage: porPagina,
      });
      if (error) throw new Error("Falha ao ler os e-mails.");
      for (const u of data.users) if (u.email) emails[u.id] = u.email;
      if (data.users.length < porPagina) break;
    }
    return emails;
  });
