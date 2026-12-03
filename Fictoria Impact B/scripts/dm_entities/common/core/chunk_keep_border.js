/**
 * chunk_keep_border.js — 给常加载区画虚线外框，只画给开了显示开关的那只。
 *
 * 做法照 Chunk Borders Lite：粒子 lifetime 1.15s、每 20t 重画，新旧重叠所以不断线；
 * player.spawnParticle 只发给本人，不用额外做可见性过滤。
 * 画的是干员那片 3×3（48×48）的外框，不是玩家所在区块；粒子定义在 RP：
 * fictoria:ck_border_hx / _hz / _v（共用一张软边贴图，颜色靠 tint 染绿）。
 *
 * 开关是每只干员的（实体 DP，见 chunk_keep.js 的 isBorderOn），关掉只影响她那片。
 * 形态固定为「四边水平虚线 + 四根角柱」，高度取玩家脚下 Y，不跟地形起伏、不加界桩。
 */
import { world, system } from "@minecraft/server";
import { getAreaRects, isBorderOn } from "./chunk_keep.js";
import { safeRun, warnOnce } from "./safe_exec.js";

// 必须小于粒子 lifetime（1.15s），否则线会闪断。
const PERIOD = 20;

// 区中心离玩家超过这个距离就不画。
const VIEW_DIST = 128;

// 四角竖线高度：玩家上下各这么多格。
const VERTICAL = 24;

// 同屏最多画几片。一片 48×48 外框约 384 颗/次（水平 192 + 竖柱 192）。
const MAX_AREAS = 4;

// 每格一颗、位置取格中点（+0.5），单颗 0.5 格长。
const STEP = 1;

// 一条边 / 一根柱最多连续失败几次就放弃它自己。
// spawnParticle 在未加载区块里抛 LocationInUnloadedChunkError，一个位置失败说明那一段没加载。
const MAX_FAILS = 5;

const HX = "fictoria:ck_border_hx";
const HZ = "fictoria:ck_border_hz";
const VT = "fictoria:ck_border_v";

/** 夹进世界高度范围：角柱是 py±24，站在极高/极低处会越界抛错。 */
function clampY(dim, y) {
    try {
        const hr = dim.heightRange;
        if (hr && Number.isFinite(hr.min) && Number.isFinite(hr.max)) {
            return Math.min(hr.max - 1, Math.max(hr.min + 1, y));
        }
    } catch (_) { /* 旧版没有 heightRange */ }

    return y;
}

/** 这片的主人有没有开边界显示。实体取不到（不在加载区块）就当关。 */
function unitWantsBorder(id) {
    if (!id) return false;

    try {
        const e = world.getEntity(id);
        return e?.isValid ? isBorderOn(e) : false;
    } catch (_) {
        return false;
    }
}

/**
 * 画一片：四边水平虚线 + 四根角柱，高度一律取玩家脚下 Y。
 *
 * 🔴 四条边 / 四根柱**各自**一份失败额度：整片共用一份时，最远那条边一进未加载区块就攒满额度，
 *    整片当场停画，屏幕上只剩头几颗。
 * @returns {{n: number, fails: number, err: Error|undefined}} 实际成功几颗
 */
function drawArea(player, a, py) {
    const dim = player.dimension;
    const x0 = a.x0;
    const z0 = a.z0;
    const x1 = x0 + a.span;
    const z1 = z0 + a.span;
    const y = clampY(dim, py + 0.2);

    let n = 0;
    let fails = 0;
    let err;

    const run = (id, count, at) => {
        let f = 0;

        for (let i = 0; i < count; i++) {
            if (f >= MAX_FAILS) return;

            try {
                player.spawnParticle(id, at(i));
                n++;
            } catch (e) {
                f++;
                fails++;
                if (err === undefined) err = e;
            }
        }
    };

    const edgeN = Math.ceil(a.span / STEP);

    // 四条水平边：每 STEP 格一颗，中心落在格中点
    run(HX, edgeN, (i) => ({ x: x0 + i * STEP + STEP / 2, y, z: z0 }));
    run(HX, edgeN, (i) => ({ x: x0 + i * STEP + STEP / 2, y, z: z1 }));
    run(HZ, edgeN, (i) => ({ x: x0, y, z: z0 + i * STEP + STEP / 2 }));
    run(HZ, edgeN, (i) => ({ x: x1, y, z: z0 + i * STEP + STEP / 2 }));

    // 四个角柱：只画玩家上下这一段，铺满世界高度没必要
    const base = Math.floor(py);
    const top = clampY(dim, base + VERTICAL);
    const bot = clampY(dim, base - VERTICAL);
    const colN = Math.max(0, Math.ceil((top - bot) / STEP));

    run(VT, colN, (i) => ({ x: x0, y: bot + i * STEP + STEP / 2, z: z0 }));
    run(VT, colN, (i) => ({ x: x1, y: bot + i * STEP + STEP / 2, z: z0 }));
    run(VT, colN, (i) => ({ x: x0, y: bot + i * STEP + STEP / 2, z: z1 }));
    run(VT, colN, (i) => ({ x: x1, y: bot + i * STEP + STEP / 2, z: z1 }));

    return { n, fails, err };
}

function drawNear(player, rects) {
    const loc = player.location;
    const dimId = player.dimension.id;

    // 先按维度与距离筛，再按远近取前几片 —— 30 片全开时也只画最近的
    const near = [];

    for (const a of rects) {
        if (a.dimId !== dimId) continue;

        const dx = loc.x - (a.x0 + a.span / 2);
        const dz = loc.z - (a.z0 + a.span / 2);
        const d2 = dx * dx + dz * dz;

        if (d2 > VIEW_DIST * VIEW_DIST) continue;

        near.push({ a, d2 });
    }

    if (near.length === 0) return;

    // 🔴 恒定近→远：不排序时顺序等于 Areas 的 Map 插入序，前一片出问题总是拖着后一片。
    near.sort((p, q) => p.d2 - q.d2);

    if (near.length > MAX_AREAS) near.length = MAX_AREAS;

    // 开关放在取前几片之后读：最多 4 次 getEntity，不是 30 次
    for (const it of near) {
        if (!unitWantsBorder(it.a.unit)) continue;

        const st = drawArea(player, it.a, loc.y);

        if (st.err) {
            const msg = st.err?.message ? st.err.message : String(st.err);
            const name = st.err?.name ? st.err.name : "Error";
            warnOnce(`ck_border|${it.a.x0}|${it.a.z0}`, `${name}: ${msg}`);
        }
    }
}

function tick() {
    const rects = getAreaRects();

    if (rects.length === 0) return;

    for (const player of world.getAllPlayers()) {
        // 玩家退出瞬间 location 会抛，属正常路径，静默跳过
        safeRun("ck_border.draw", () => drawNear(player, rects), undefined, { silent: true });
    }
}

export function initChunkKeepBorder() {
    system.runInterval(() => safeRun("ck_border.tick", tick), PERIOD);

    console.warn("[ChunkKeep] 常加载区边界粒子已启动");
}
