import { NextRequest } from "next/server";
import { WARERA_TRPC, cacheGet, cacheSet, fetchWithTimeout, mapLimit, pickKey, upstreamHeaders } from "@/lib/warera";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const IRAQ_ID = "683ddd2c24b5a2e114af15c3";
const CACHE_TTL_MS = 2 * 60 * 1000;

type AnyObj = Record<string, any>;

async function trpcGet(proc: string, inp: unknown, headers: Record<string, string>) {
  const url = `${WARERA_TRPC}/${proc}${inp !== undefined ? `?input=${encodeURIComponent(JSON.stringify(inp))}` : ""}`;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetchWithTimeout(url, { headers }, 12000);
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after") || 0);
        await new Promise((r) => setTimeout(r, Math.min(4000, Math.max(900, ra * 1000 || 900 * (i + 1)))));
        continue;
      }
      if (!res.ok) return null;
      const json = await res.json();
      return json?.result?.data ?? null;
    } catch {
      if (i === 2) return null;
    }
  }
  return null;
}

function tierFromCode(code: string | undefined | null): { tier: number; rarity: string; labelAr: string } {
  const c = String(code || "");
  const m = c.match(/(\d+)$/);
  const n = m ? Number(m[1]) : 1;
  if (n >= 6) return { tier: 6, rarity: "mythic", labelAr: "خرافي (T6)" };
  if (n === 5) return { tier: 5, rarity: "legendary", labelAr: "أسطوري (T5)" };
  if (n === 4) return { tier: 4, rarity: "epic", labelAr: "ملحمي (T4)" };
  if (n === 3) return { tier: 3, rarity: "rare", labelAr: "نادر (T3)" };
  if (n === 2) return { tier: 2, rarity: "uncommon", labelAr: "غير شائع (T2)" };
  return { tier: 1, rarity: "common", labelAr: "شائع (T1)" };
}

function summarizeSideRanking(items: AnyObj[], userId: string) {
  const withLoot = items.filter((x) => x?.lootItem && typeof x.lootItem === "object");
  const lowestLoot = withLoot.length ? withLoot[withLoot.length - 1] : null;
  const highestLoot = withLoot.length ? withLoot[0] : null;

  const byTier: Record<number, { tier: number; rarity: string; labelAr: string; minDmg: number; count: number; sampleCode: string }> = {};
  for (const row of withLoot) {
    const info = tierFromCode(row.lootItem?.code);
    const dmg = Number(row.value || 0);
    if (!byTier[info.tier]) {
      byTier[info.tier] = { ...info, minDmg: dmg, count: 1, sampleCode: row.lootItem?.code || "item" };
    } else {
      byTier[info.tier].count++;
      if (dmg < byTier[info.tier].minDmg) {
        byTier[info.tier].minDmg = dmg;
        byTier[info.tier].sampleCode = row.lootItem?.code || byTier[info.tier].sampleCode;
      }
    }
  }

  let myEntry: AnyObj | null = null;
  if (userId) {
    const hit = items.find((x) => x?.user === userId);
    if (hit) {
      myEntry = {
        rank: hit.rank ?? null,
        damage: Number(hit.value || 0),
        hasLoot: !!hit.lootItem,
        lootCode: hit.lootItem?.code || null,
        lootTier: hit.lootItem ? tierFromCode(hit.lootItem.code).rarity : null,
      };
    }
  }

  return {
    rankedCount: items.length,
    lootSlots: withLoot.length,
    minLootDmg: lowestLoot ? Number(lowestLoot.value || 0) : null,
    minLootCode: lowestLoot?.lootItem?.code || null,
    minLootRarity: lowestLoot ? tierFromCode(lowestLoot.lootItem.code).rarity : null,
    topDmg: highestLoot ? Number(highestLoot.value || 0) : (items[0] ? Number(items[0].value || 0) : 0),
    tiers: Object.values(byTier).sort((a, b) => a.tier - b.tier),
    myEntry,
  };
}

export async function GET(req: NextRequest) {
  const userId = (req.nextUrl.searchParams.get("userId") || "").trim();
  const force = req.nextUrl.searchParams.get("refresh") === "1";
  const cacheKey = `iraq:phase1:loot-radar:v2:${userId || "anon"}`;

  if (!force) {
    const cached = cacheGet<AnyObj>(cacheKey);
    if (cached) return Response.json({ ...cached, cacheStatus: "HIT" });
  }

  const key = pickKey(req);
  const hasKey = Boolean(key);
  const headers = upstreamHeaders(key);
  const fetchedAt = Date.now();
  const MAX_BATTLES = hasKey ? 24 : 12;
  const CONC = hasKey ? 8 : 4;

  try {
    // Reuse static metadata from cache when available to save WarEra quota
    const [battlesResp, countries, regionsObj, alliancesResp] = await Promise.all([
      trpcGet("battle.getBattles", { isActive: true, limit: 60 }, headers),
      cacheGet<AnyObj[]>("meta:countries") ?? trpcGet("country.getAllCountries", undefined, headers),
      cacheGet<AnyObj>("meta:regions") ?? trpcGet("region.getRegionsObject", undefined, headers),
      cacheGet<AnyObj>("meta:alliances") ?? trpcGet("alliance.getManyPaginated", { limit: 50 }, headers),
    ]);

    if (Array.isArray(countries) && countries.length) cacheSet("meta:countries", countries, 15 * 60 * 1000);
    if (regionsObj && typeof regionsObj === "object") cacheSet("meta:regions", regionsObj, 30 * 60 * 1000);
    if (alliancesResp?.items?.length) cacheSet("meta:alliances", alliancesResp, 15 * 60 * 1000);

    const rawBattles: AnyObj[] = Array.isArray(battlesResp?.items) ? battlesResp.items : [];
    if (!rawBattles.length) {
      return Response.json(
        { error: "تم تجاوز حد طلبات WarEra مؤقتاً (429) — انتظر ثوانٍ ثم اضغط تحديث." },
        { status: 429 },
      );
    }

    const cById = new Map<string, AnyObj>();
    for (const c of Array.isArray(countries) ? countries : []) cById.set(c._id, c);
    const iraq = cById.get(IRAQ_ID);
    const pastaMemberIds = new Set<string>();
    const pasta = (alliancesResp?.items || []).find((a: AnyObj) => a._id === iraq?.allianceId);
    for (const m of pasta?.memberCountries || []) if (m?.country) pastaMemberIds.add(m.country);
    const regions = regionsObj && typeof regionsObj === "object" ? regionsObj : {};

    const rankedBattles = rawBattles
      .map((b) => {
        const atkId = b?.attacker?.country;
        const defId = b?.defender?.country;
        const isIraq = atkId === IRAQ_ID || defId === IRAQ_ID;
        const isPasta = pastaMemberIds.has(atkId) || pastaMemberIds.has(defId);
        const atkPool = Number(b?.attacker?.moneyPool || 0);
        const defPool = Number(b?.defender?.moneyPool || 0);
        const atkRate = Number(b?.attacker?.moneyPer1kDamages || 0);
        const defRate = Number(b?.defender?.moneyPer1kDamages || 0);
        const hasBounty = atkPool > 0 || defPool > 0 || atkRate > 0 || defRate > 0;
        const priority = (isIraq ? 1000 : 0) + (isPasta ? 200 : 0) + (hasBounty ? 100 : 0) + Math.min(99, atkPool + defPool);
        return { b, isIraq, isPasta, hasBounty, priority };
      })
      .sort((a, b) => b.priority - a.priority)
      .slice(0, MAX_BATTLES);

    const enriched = await mapLimit(rankedBattles, CONC, async ({ b, isIraq, isPasta, hasBounty }) => {
      const [atkRank, defRank] = await Promise.all([
        trpcGet("battleRanking.getRanking", { battleId: b._id, type: "user", side: "attacker", dataType: "damage", limit: 35 }, headers),
        trpcGet("battleRanking.getRanking", { battleId: b._id, type: "user", side: "defender", dataType: "damage", limit: 35 }, headers),
      ]);

      const atkC = cById.get(b?.attacker?.country) || {};
      const defC = cById.get(b?.defender?.country) || {};
      const targetReg = regions[b?.defender?.region] || regions[b?.attacker?.region] || {};
      const round = b?.currentRound || {};
      const atkDmg = Number(round?.attacker?.damages ?? b?.attacker?.damages ?? 0);
      const defDmg = Number(round?.defender?.damages ?? b?.defender?.damages ?? 0);
      const totalDmg = atkDmg + defDmg;
      const atkPct = totalDmg > 0 ? Math.round((atkDmg / totalDmg) * 100) : 50;

      const atkSummary = summarizeSideRanking(atkRank?.items || [], userId);
      const defSummary = summarizeSideRanking(defRank?.items || [], userId);

      const thresholds = [atkSummary.minLootDmg, defSummary.minLootDmg].filter((x): x is number => x !== null && x > 0);
      const easiestLootDmg = thresholds.length ? Math.min(...thresholds) : null;

      return {
        _id: b._id,
        type: b.type || "war",
        isIraq,
        isPasta,
        hasBounty,
        regionName: targetReg?.name || "منطقة نشطة",
        regionCode: targetReg?.code || null,
        deposit: targetReg?.deposit || null,
        roundNumber: Number(round?.number ?? 1),
        roundsToWin: Number(b?.roundsToWin ?? 2),
        totalDmg,
        hitCount: Number(b?.attacker?.hitCount || 0) + Number(b?.defender?.hitCount || 0),
        updatedAt: b.updatedAt || b.createdAt || null,
        easiestLootDmg,
        maxBountyRate: Math.max(Number(b?.attacker?.moneyPer1kDamages || 0), Number(b?.defender?.moneyPer1kDamages || 0)),
        totalBountyPool: Math.round((Number(b?.attacker?.moneyPool || 0) + Number(b?.defender?.moneyPool || 0)) * 100) / 100,
        attacker: {
          countryId: b?.attacker?.country || null,
          code: atkC.code || "",
          name: atkC.name || "—",
          damages: atkDmg,
          pct: atkPct,
          wonRounds: Number(b?.attacker?.wonRoundsCount ?? 0),
          points: Number(round?.attacker?.points ?? 0),
          hitCount: Number(b?.attacker?.hitCount ?? 0),
          moneyPool: Math.round(Number(b?.attacker?.moneyPool || 0) * 100) / 100,
          moneyPoolTotal: Math.round(Number(b?.attacker?.moneyPoolTotal || 0) * 100) / 100,
          moneyPer1kDamages: Number(b?.attacker?.moneyPer1kDamages || 0),
          bountyEffectiveAt: b?.attacker?.bountyEffectiveAt || null,
          loot: atkSummary,
        },
        defender: {
          countryId: b?.defender?.country || null,
          code: defC.code || "",
          name: defC.name || "—",
          damages: defDmg,
          pct: 100 - atkPct,
          wonRounds: Number(b?.defender?.wonRoundsCount ?? 0),
          points: Number(round?.defender?.points ?? 0),
          hitCount: Number(b?.defender?.hitCount ?? 0),
          moneyPool: Math.round(Number(b?.defender?.moneyPool || 0) * 100) / 100,
          moneyPoolTotal: Math.round(Number(b?.defender?.moneyPoolTotal || 0) * 100) / 100,
          moneyPer1kDamages: Number(b?.defender?.moneyPer1kDamages || 0),
          bountyEffectiveAt: b?.defender?.bountyEffectiveAt || null,
          loot: defSummary,
        },
      };
    });

    const summary = {
      activeScanned: enriched.length,
      totalActiveBattles: rawBattles.length,
      iraqCount: enriched.filter((x) => x.isIraq).length,
      pastaCount: enriched.filter((x) => x.isPasta).length,
      bountyCount: enriched.filter((x) => x.hasBounty).length,
      totalBountyPool: Math.round(enriched.reduce((s, x) => s + x.totalBountyPool, 0) * 100) / 100,
      bestRate: enriched.reduce((m, x) => Math.max(m, x.maxBountyRate), 0),
      lowestLootDmg: enriched
        .map((x) => x.easiestLootDmg)
        .filter((v): v is number => v !== null && v > 0)
        .sort((a, b) => a - b)[0] ?? null,
    };

    const payload = {
      fetchedAt,
      source: "api2.warera.io/trpc",
      sampleMode: hasKey ? "full" : "lite",
      userId: userId || null,
      summary,
      battles: enriched,
    };

    cacheSet(cacheKey, payload, CACHE_TTL_MS);
    return Response.json({ ...payload, cacheStatus: "MISS" });
  } catch (e) {
    return Response.json(
      { error: "تعذّر تحميل رادار اللوت والبونتي", details: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
