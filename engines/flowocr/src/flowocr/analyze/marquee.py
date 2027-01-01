"""横滚拼接（`build_tracks --link-marquee`，默认开；text-fx 计划识别的 b 条）。

横滚（整句比可视范围宽、从右往左滑过）在 `build_runs` 里碎成很多短 run：框贴住两边不动，相邻两次采样只重叠一半左右，
文本门（`text_sim` ≥ 0.55）接不上；进屏时只露出 2–3 个字的头、出屏时剩几个字的尾也各成一条。
这一遍在 run 都收尾之后把碎片并回去——放在收尾之后，是因为护栏要看接缝前后有没有静止段、推进稳不稳，
连链途中还不知道；并错了也不会焊进 run 里拆不开。没有被并的 run 原样留下（同一个对象）。

**一、按文本接成链**（同一句字的各个窗口）。run 按起点排序，逐条试着接到还开着的链上：
  - 同一条带：接缝处两边的框纵向中心相距 ≤ 半个字高、字高比 ≤ 1.5；时间上挨着（起点不晚于链的末次观测后一个采样间隔的余量）；
    这条 run 的第一个窗口贴住链的左沿或右沿（`MARQUEE_EDGE_TOL` 个字高以内）。
  - 文本：每个窗口（一次读数）在链拼出的整句 T 里找位置（`align`）。比较前逐字 `textfold.fold`、去空白；
    重叠 ≥5 字时容每 10 字 1 个、至少 1 个读错（含一处增删），不到 5 字的要逐字相同；
    窗口伸出 T 的末尾时，部分重叠要 ≥ `MARQUEE_MIN_OVERLAP` 个全角字宽，T 整个是窗口开头（刚进屏的头）的只要 ≥2 字。
  - 护栏（防止同一位置的字幕换句被当成横滚），都满足才接：
    1. 贴边一致：每个时刻最左的窗口没贴住链的左沿时，它必须从整句的头开始（左边没被裁，头就在那里）；
       最右的窗口没贴住右沿时，它必须到整句的尾。同一时刻两个窗口文本重叠的，框也要相交，左边那个在整句里也靠前。
       这条挡住大多数换句：居中的字幕两边都不贴，左对齐的贴左沿却不到整句的尾。
    2. 不是"静止—一跳—静止"：接缝前一条 run 的最后 `MARQUEE_STATIC_READS` 次和这一条的前几次都是原地读到同样的字，就不接
       （慢速横滚偶尔两次读到同样的字不算静止段；走走停停的横滚停顿只在接缝的一侧）。
    3. 推进单调同向：每个时刻最左窗口的起点、最右窗口的终点在整句里不往回退（容 1 个字），
       每一步推进不超过整条链中位速度的 `MARQUEE_SPEED_JUMP` 倍加 2 个字（停顿、缓变可以，乱跳不行）。
    原有窗口在接之前就违反的不算新违反（只看这次接上去的 run 带来的）。
  - 同一时刻 det 把一行切成几块（句间空白处）的，各块各自找位置；整块被链的文本包住的（重读的一截）也并进来。

**二、按位置把相邻的几句接成一次滚动**（D2：一次连续的横滚一条，屏上空了才断）。链 Y 的第一个窗口贴住右沿进屏时，
前一条链 X 还在屏上（或末次观测就在前一个采样点）、在同一条带、在 Y 的左边，两条都在往左走、速度比 ≤ `MARQUEE_SPEED_RATIO`，就接成一组。
一组里至少有一条链"宽"（某一刻窗口同时贴住左右沿、且文本在推进：整句比可视范围宽），或者接着一次横滚（D2 封顶后另起的链，
继承它接着的那条链所在组的判定），才算横滚；否则拆回各条链（同一条道上先后飞过的弹幕不接）。继承要前一组先落成：组按组首的起点排着落。

**三、落成事件**。一组（或一条有 ≥2 条 run、或本身就宽的链）并成一条 run：文本逐位置多数投票（按窗口对齐时没有增删的读数投票），
几句之间空一格；`box` 是看得见部分的并集；`boxes[]` 是整句的虚框（D1）：每个采样点按窗口在整句里的偏移和字宽
（`textfold.cw`，全角 1、半角 0.5；每个全角字宽多少像素取各窗口的中位）反推整句左沿，几句之间的间距按同一时刻各自的位置量
（没有同屏的时刻按速度外推），同一时刻取中位去噪，不拟合直线（走走停停、变速照原样）。带 `moving`；宽的另带 `scrolling`。
连着滚超过 `MARQUEE_SPAN_US` 的按 run 的边界切开（D2），切开的各段照各自的虚框位置接着滚。一条链从第一个窗口算起超过这个时长就不再往上接，
后来的 run 另起一条链：循环播报的 ticker 每接一条 run 都要重拼整条链，不封顶就按时长的平方以上变慢（540 s 的连续横滚 18 s → 4 s）。
"""
from __future__ import annotations

import dataclasses
import functools
import math
import statistics
import unicodedata
from difflib import SequenceMatcher

from flowocr import textfold
from flowocr.analyze.regioncuts import cut_hit

MARQUEE_EDGE_TOL = 2.0
"""贴边的容差（字高）：框的左右沿离链（或组）的左右沿不到这么多个字高就算贴住。被屏边裁掉半个的字 det 常不框进去，
框沿离屏边差出将近一个字（fx-dev marquee-3 出屏的窗口左沿落在 44–56 px，字高 70）；被裁的字后面还跟着句间的全角空格时差两个字
（fx-dev ticker-4 `た　明日…` 出条带时框左沿离裁边 35 px，字高 24）；
条带横滚（ticker）的裁边也不在画面边上（fx-dev ticker 的裁边 77 px，框落在 68–72 px）。"""

MARQUEE_MIN_OVERLAP = 3.0
"""窗口伸出整句末尾时，和整句的部分重叠至少这么多个全角字宽（半角算半个）。短重叠（`万盎司`、`了19`、英文的 `the `）
在不相干的两句间也常见；贴边一致那条护栏挡住大多数，这条再挡一层。T 整个是窗口开头的（刚进屏只露 2–3 个字）不受它管。
4 挡掉了真接缝（fx-dev ticker-4 `静かに、誰か来る窓の外` 接 `窓の外で雪が…`，0.5 s 一采样只重叠 3 个字）。"""

MARQUEE_STATIC_READS = 3
"""静止段：一条不在动的 run 在接缝那头连着这么多次读到同样的字（`textfold.bare` 之后）。慢速横滚偶尔两次读到同样的字不算。"""

MARQUEE_SPEED_JUMP = 3.0
"""推进的一步（按时间归一）超过整条链中位速度的这么多倍再加 2 个字，算乱跳。至少 3 步才判。"""

MARQUEE_SPEED_RATIO = 1.5
"""按位置接相邻两句时，两条链的速度（整句虚框左沿的斜率）相差不超过这么多倍。量不出速度的一方不比。"""

MARQUEE_SPAN_US = 60_000_000
"""D2：一次连续的横滚超过这么长就按 run 的边界切开（循环播报的 ticker 不让一条事件无限长）。"""

MARQUEE_HOP_SHARE = 2 / 3
"""整句虚框往左挪的总量里，单独一步最多占这么多：多了是一跳，不是滚动——q-hsr-s2 的按键提示（读一次、左跳 68 px 后停着）、
q-wuwa-s2 跳着飘的伤害数字（两次读数只有一步，拼成过 `358358`）、q-gi-s1 贴左边的 `Enter`。匀速两步各占一半；走走停停的横滚也是分很多步挪的。"""


@dataclasses.dataclass
class Win:
    """一个窗口 = 一次读数：时刻、看得见的框、逐字的 (fold 后的字, 原字含前面的空白)、出自哪条 run 的第几票。"""
    t: int
    box: list[float]
    toks: list[tuple[str, str]]
    run: int
    k: int


def key(c: str) -> str:
    """比较用的字：`textfold.fold` 再去掉浊点、半浊点（`て` / `で`、`さ` / `ざ`、`ハ` / `パ`）。rec 在滚动的字上常读丢、读多浊点，
    yt 那段一处接缝 6 个字里就差了两处（`てもわざわさ` / `でもわざわざ`）；浊点不改字的位置，拼接只看位置对不对得上。"""
    f = textfold.fold(c)
    d = unicodedata.normalize("NFD", f)
    return unicodedata.normalize("NFC", d.replace("\u3099", "").replace("\u309a", "")) if d != f else f


def tokens(text: str) -> list[tuple[str, str, str | None]]:
    """逐字切成 (比较键, 原字, 前面的空白)：空白不成字；前面的空白是 "" = 紧挨着上一个字，None = 窗口的第一个字（看不出来）。"""
    out: list[tuple[str, str, str | None]] = []
    pend = ""
    for c in text:
        if c.isspace():
            pend = pend or c
            continue
        out.append((key(c), c, pend if out else None))
        pend = ""
    return out


def width(toks) -> float:
    """一串字占几个全角字宽（含字前面的空白）。"""
    return sum(textfold.cw(c) for tok in toks for c in (tok[2] or "") + tok[1])


def lev(a: list[str], b: list[str]) -> int:
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
        prev = cur
    return prev[-1]


def allowed(k: int) -> int:
    return 0 if k < 5 else max(1, k // 10)


def align(T: list[str], w: list[str], lo: int, min_end: int = 0, short_ok: bool = False) -> tuple[int, int, int, bool] | None:
    """窗口 `w` 放在整句 `T` 的哪里（起点不早于 `lo`；整个落在 T 里的，终点不早于 `min_end`；`short_ok`：T 的尾巴是上一刻
    贴着右沿刚进屏的字，伸出 T 末尾的窗口和它重叠 2 个字就够）：返回 (p, q, 读错数, 有没有增删)——`w[:q]` 对 `T[p:]` 的一段，
    `w[q:]` 伸出 T 的末尾（是新字）。候选起点取 difflib 的匹配块对出来的对角线，读错数 ≤ `allowed(重叠字数)`；
    多个候选取读错少的、再取靠前的（重复的短语取先出现的那处）。放不下返回 None。"""
    n, m = len(T), len(w)
    lo = max(lo, min_end - m)                         # 终点不早于 min_end 等于起点不早于 min_end - m；从那里开始找：
    if not n or not m or lo >= n:                     # difflib 只给一种对法，重复的短语它对上前一处，后一处就不在候选里
        return None
    minb = 1 if m <= 2 else 2
    sm = SequenceMatcher(None, T[lo:], w, autojunk=False)
    cands = sorted({lo + i - j for i, j, size in sm.get_matching_blocks() if size >= minb and i - j >= 0})
    best = None
    for p in cands:
        L = n - p
        if L <= 0:
            continue
        if L >= m:                                    # 整个窗口落在 T 里
            if p + m < min_end:
                continue
            k, q = m, m
            seg = T[p:p + m]
            cost = sum(x != y for x, y in zip(seg, w))
            indel = False
            if cost > allowed(k) and k >= 5:
                alts = [lev(T[p:p + m + d], w) for d in (-1, 1) if 1 <= m + d <= L]
                if alts and min(alts) < cost:
                    cost, indel = min(alts), True
        else:                                         # 窗口伸出 T 的末尾
            k, q = L, L
            cost = sum(x != y for x, y in zip(T[p:], w[:L]))
            indel = False
            if cost > allowed(k) and k >= 5:
                for d in (-1, 1):
                    if 1 <= L + d <= m:
                        c = lev(T[p:], w[:L + d])
                        if c < cost:
                            cost, q, indel = c, L + d, True
            if p > 0 and not short_ok and sum(textfold.cw(c) for x in T[p:] for c in x) < MARQUEE_MIN_OVERLAP:
                continue                              # 部分重叠太短；T 整个是窗口开头（p = 0，刚进屏的头）不管
        if k < 2 or cost > allowed(k):
            continue
        key = (cost, p)
        if best is None or key < best[0]:
            best = (key, (p, q, cost, indel))
    return best[1] if best else None


class Strip:
    """一条链拼出的整句：逐位置的投票——字按 `textfold.fold` 投（浊点照样分开投），字前面有没有空白另投
    （窗口的第一个字不投空白）；`keys` 是各位置多数字的比较键（`key`）。"""

    def __init__(self) -> None:
        self.votes: list[dict[str, list]] = []
        self.best: list[str] = []
        self.keys: list[str] = []
        self.space: list[list] = []

    def vote(self, pos: int, tok: tuple[str, str, str | None]) -> None:
        f = textfold.fold(tok[1])
        if pos == len(self.keys):
            self.votes.append({})
            self.best.append(f)
            self.keys.append(tok[0])
            self.space.append([0, 0, " "])
        d = self.votes[pos]
        d.setdefault(f, [0, tok[1]])[0] += 1
        if d[f][0] > d.get(self.best[pos], [0])[0]:
            self.best[pos] = f
            self.keys[pos] = tok[0]
        if tok[2] is not None:
            sp = self.space[pos]
            sp[1 if tok[2] else 0] += 1
            if tok[2]:
                sp[2] = tok[2]

    def toks(self) -> list[tuple[str, str, str]]:
        return [(k, d[b][1], sp[2] if i and sp[1] > sp[0] else "")
                for i, (k, b, d, sp) in enumerate(zip(self.keys, self.best, self.votes, self.space))]

    def text(self) -> str:
        return "".join(sp + c for _, c, sp in self.toks())


def stitch(wins: list[Win]) -> tuple[Strip, dict[int, tuple[int, int]]]:
    """按时间（同一时刻按左沿）把窗口逐个放进整句：返回整句和每个放下的窗口在整句里的 [s, e)（按 `id(win)`）。
    起点不早于上一个时刻最左窗口的起点减 1（推进单调、容 1 个字的抖动）；贴着右沿的窗口，终点不早于此前贴右沿的终点减 1
    （进屏的是新字：ticker 里重复的短语 `See you tomorrow` 第二次进屏时不能放回第一次那处）。
    第一遍放不下的，等整句拼完再试一次、只认整个落在整句里的（det 在句间空白处把一行切开时，右边那块进屏时整句还没拼到它，
    后来别的窗口读过了这一段）。不到 2 个字的窗口不放（一个字哪里都对得上）；还放不下的跳过。"""
    st = Strip()
    pos: dict[int, tuple[int, int]] = {}
    if not wins:
        return st, pos
    right = max(w.box[2] for w in wins) - MARQUEE_EDGE_TOL * statistics.median(w.box[3] - w.box[1] for w in wins)
    prev_smin, cur_t, cur_smin = 0, None, None
    prev_er, cur_er = 0, 0
    last_f, last_p = None, -1
    retry: list[tuple[Win, int, int]] = []
    for w in sorted(wins, key=lambda w: (w.t, w.box[0])):
        if w.t != cur_t:
            if cur_smin is not None:
                prev_smin = cur_smin
            prev_er = max(prev_er, cur_er)
            cur_t, cur_smin = w.t, None
        f = [x for x, _, _ in w.toks]
        if len(f) < 2:
            continue
        lo = max(0, prev_smin - 1)
        at_r = w.box[2] >= right
        if not st.keys:
            p, q, indel = 0, 0, False
        elif f == last_f and last_p >= lo:            # 快路：和上一个放下的窗口逐字相同（静止、停顿），放在同一处
            p, q, indel = last_p, len(f), False
        else:
            a = align(st.keys, f, lo, prev_er - 1 if at_r else 0, short_ok=at_r and prev_er == len(st.keys))
            if a is None:
                retry.append((w, lo, prev_er - 1 if at_r else 0))
                continue
            p, q, _, indel = a
        place(st, pos, w, p, q, indel)
        if at_r:
            cur_er = max(cur_er, pos[id(w)][1])
        last_f, last_p = f, p
        cur_smin = p if cur_smin is None else min(cur_smin, p)
    for w, lo, min_end in retry:
        f = [x for x, _, _ in w.toks]
        a = align(st.keys, f, lo, min_end)
        if a is not None and a[1] == len(f):
            place(st, pos, w, a[0], a[1], a[3])
    return st, pos


def place(st: Strip, pos: dict, w: Win, p: int, q: int, indel: bool) -> None:
    """窗口 `w` 的前 `q` 个字对上整句的 `p` 起（没有增删的才投票），其余接在整句后面；记下它的 [s, e)。"""
    if not indel:
        for i in range(q):
            st.vote(p + i, w.toks[i])
    for tok in w.toks[q:]:
        st.vote(len(st.keys), tok)
    n = len(w.toks)
    pos[id(w)] = (p, len(st.keys) if q < n else min(len(st.keys), p + n))


def run_wins(r, ri: int) -> list[Win]:
    """run 的每次读数一个窗口（框是那次读数的真实框，`Run.oboxes`）。"""
    return [Win(t, list(b), tokens(x), ri, k) for k, (t, x, b) in enumerate(zip(r.times, r.texts, r.oboxes))
            if x.strip()]


@dataclasses.dataclass
class Chain:
    runs: list[int]
    wins: list[Win]
    strip: Strip
    pos: dict[int, tuple[int, int]]
    bad: set[int]
    """违反护栏的窗口（`id(win)`）：接之前就违反的，后面不再算它的账。"""

    @functools.cached_property
    def t_first(self) -> int:
        return min(w.t for w in self.wins)

    @functools.cached_property
    def t_last(self) -> int:
        return max(w.t for w in self.wins)

    def placed(self) -> list[Win]:
        return [w for w in self.wins if id(w) in self.pos]

    def extent(self) -> tuple[float, float, float]:
        ws = self.placed() or self.wins
        h = statistics.median(w.box[3] - w.box[1] for w in ws)
        return min(w.box[0] for w in ws), max(w.box[2] for w in ws), MARQUEE_EDGE_TOL * h


def by_time(ws: list[Win]) -> dict[int, list[Win]]:
    out: dict[int, list[Win]] = {}
    for w in sorted(ws, key=lambda w: (w.t, w.box[0])):
        out.setdefault(w.t, []).append(w)
    return out


def slides(ch: Chain, w: Win, side: int) -> bool:
    """窗口 `w` 露出来的这一头（`side` 0 = 头 / 左沿，1 = 尾 / 右沿）在别的时刻也露着、框沿往左挪过（早的在右、晚的在左，
    至少 max(8 px, 0.3 字高)）：这一头是在滚动的字的头尾，不是原地换了一句。几句之间隔着空的横滚，句尾露在条带中间、
    下一句后来才从右边进来，整句的末尾不在这里，靠这条认。"""
    i, j = (0, 0) if side == 0 else (1, 2)
    me = ch.pos[id(w)][i]
    h = w.box[3] - w.box[1]
    for v in ch.placed():
        if v.t == w.t or abs(ch.pos[id(v)][i] - me) > 1:
            continue
        a, b = (v, w) if v.t < w.t else (w, v)
        if a.box[j] - b.box[j] >= max(8.0, 0.3 * h):
            return True
    return False


def neighbour(ctx: dict[int, list[Win]], w: Win, side: int, lim: float, tol: float) -> bool:
    """同一时刻、同一条带里，`w` 的这一侧（0 左 / 1 右）、链的左右沿 `lim` 以内还有别的读数：整句在那边接着，只是在另一条 run 里
    （det 在句间把一行切开、还没接上来）。"""
    for v in ctx.get(w.t, ()):
        if v is w or not same_band(v.box, w.box):
            continue
        if side == 1 and v.box[0] >= w.box[2] - tol and v.box[2] <= lim + tol:
            return True
        if side == 0 and v.box[2] <= w.box[0] + tol and v.box[0] >= lim - tol:
            return True
    return False


def violations(ch: Chain, ctx: dict[int, list[Win]]) -> set[int]:
    """护栏 1（贴边一致、同时刻的窗口不打架）和护栏 3（贴边处推进单调、不乱跳）在这条链上违反的窗口。
    贴边一致：最左的窗口没贴左沿就得从整句的头开始，最右的没贴右沿就得到整句的尾——除非这一头在别的时刻也露着、
    跟着往左挪过（`slides`，几句之间隔着空的横滚），或者同一时刻那一侧还有别的读数（`neighbour`，`ctx` 是全部候选读数按时刻的索引）。"""
    L, R, tol = ch.extent()
    n = len(ch.strip.keys)
    bad: set[int] = set()
    series_s: list[tuple[int, int, Win]] = []
    series_e: list[tuple[int, int, Win]] = []
    for t, ws in by_time(ch.placed()).items():
        lm = min(ws, key=lambda w: ch.pos[id(w)][0])
        rm = max(ws, key=lambda w: ch.pos[id(w)][1])
        s, e = ch.pos[id(lm)][0], ch.pos[id(rm)][1]
        if lm.box[0] > L + tol and s > 1 and not slides(ch, lm, 0) and not neighbour(ctx, lm, 0, L, tol):
            bad.add(id(lm))
        if rm.box[2] < R - tol and e < n - 1 and not slides(ch, rm, 1) and not neighbour(ctx, rm, 1, R, tol):
            bad.add(id(rm))
        for a, b in zip(ws, ws[1:]):                  # 同一时刻：文本重叠的框要相交，左边的在整句里靠前
            (sa, ea), (sb, eb) = ch.pos[id(a)], ch.pos[id(b)]
            if sb < sa - 1 or (min(ea, eb) - max(sa, sb) > 1 and a.box[2] < b.box[0]):
                bad.add(id(b))
        if lm.box[0] <= L + tol:
            series_s.append((t, s, lm))
        if rm.box[2] >= R - tol:
            series_e.append((t, e, rm))
    # 推进：贴着左沿的最左窗口的起点、贴着右沿的最右窗口的终点（字在边下面滚过去的位置）。没贴边的那一刻不比：
    # 句尾露在条带中间时最右窗口的终点停在句尾，下一句的头可能在另一条 run 里
    for series in (series_s, series_e):
        steps = [(b[1] - a[1], b[0] - a[0], b[2]) for a, b in zip(series, series[1:]) if b[0] > a[0]]
        for d, _, w in steps:
            if d < -1:
                bad.add(id(w))
        rates = [d / dt for d, dt, _ in steps if d > 0]
        if len(steps) < 3 or not rates:
            continue
        med = statistics.median(rates)
        for d, dt, w in steps:
            if d > MARQUEE_SPEED_JUMP * med * dt + 2:
                bad.add(id(w))
    return bad


def static_end(r, head: bool) -> bool:
    """护栏 2：不在动的 run 在这一头连着 `MARQUEE_STATIC_READS` 次读到同样的字。"""
    if r.moving or len(r.texts) < MARQUEE_STATIC_READS:
        return False
    xs = r.texts[:MARQUEE_STATIC_READS] if head else r.texts[-MARQUEE_STATIC_READS:]
    return len({textfold.bare(x) for x in xs}) == 1


def across_cut(earlier, later, cuts) -> bool:
    """两条 run 之间隔着自选范围的时间切点，不许接回去：`build_runs` 在切点断开时记的 `clip_end` / `clip_start`，
    或者末次读数和首次读数之间有切点切到两条之一的框（两端都离切点超过一个采样间隔时，`build_runs` 不记截断）。"""
    if earlier.clip_end is not None or later.clip_start is not None:
        return True
    lo = earlier.times[-1] if earlier.times else earlier.t_start
    hi = later.times[0] if later.times else later.t_start
    return bool(cuts) and any(cut_hit(cuts, b, lo, hi) is not None for b in (earlier.box, later.box))


def same_band(a: list[float], b: list[float]) -> bool:
    """同一条带：两框纵向重叠 ≥ 矮的那个的 0.7。不比框高——同一行字的 det 框有时把条带的底板边一起框进去，
    高出一倍（fx-dev ticker-3 同一句的框高 42–90 px）；上下相邻的两行重叠不到这么多。"""
    lo, hi = max(a[1], b[1]), min(a[3], b[3])
    h = min(a[3] - a[1], b[3] - b[1])
    return h > 0 and hi - lo >= 0.7 * h


def try_join(ch: Chain, ri: int, wins: list[Win], ctx: dict[int, list[Win]]) -> Chain | None:
    """试着把 run `ri` 接到链上：文本放得下（它的第一个窗口和至少一半窗口），护栏都过。过了返回新链，不过返回 None。"""
    first = min(wins, key=lambda w: (w.t, w.box[0]))
    near = [w for w in ch.placed() if w.t <= first.t] or ch.placed()
    if not near:
        return None
    tn = max(w.t for w in near)
    ref = [w for w in near if w.t == tn]
    if not any(same_band(w.box, first.box) for w in ref):
        return None
    L, R, tol = ch.extent()
    if not (first.box[0] <= L + tol or abs(first.box[2] - R) <= tol or tn == first.t):
        return None                                   # 到了链的左沿（或更左：字往左走了）、贴着右沿，或者和链上的窗口同时在屏
    allw = ch.wins + wins
    st, pos = stitch(allw)
    if id(first) not in pos or sum(id(w) in pos for w in wins) * 2 < len(wins):
        return None
    new = Chain(ch.runs + [ri], allw, st, pos, set())
    bad = violations(new, ctx)
    if bad - ch.bad:
        return None
    new.bad = bad
    return new


def px_per_cw(ws: list[Win], pos: dict[int, tuple[int, int]]) -> float | None:
    vals = []
    for w in ws:
        if id(w) not in pos:
            continue
        cw = width(w.toks)
        if cw >= 2:
            vals.append((w.box[2] - w.box[0]) / cw)
    return statistics.median(vals) if vals else None


def virtual_x0(ch: Chain, ppc: float) -> dict[int, float]:
    """每个时刻整句左沿的位置：没贴左沿的窗口左沿就是它在整句里起点的位置，没贴右沿的用右沿反推，两边都贴的取两者平均。"""
    L, R, tol = ch.extent()
    toks = ch.strip.toks()
    pre = [0.0]
    for tok in toks:
        pre.append(pre[-1] + width([tok]))
    out: dict[int, float] = {}
    for t, ws in by_time(ch.placed()).items():
        xs = []
        for w in ws:
            s, e = ch.pos[id(w)]
            a = w.box[0] - ppc * pre[s]
            b = w.box[2] - ppc * pre[min(e, len(toks))]
            tl, tr = w.box[0] <= L + tol, w.box[2] >= R - tol
            xs.append(a if not tl else b if not tr else (a + b) / 2)
        out[t] = statistics.median(xs)
    return out


def wide(ch: Chain, runs: list) -> bool:
    """整句比可视范围宽：某一刻窗口同时贴住链的左右沿，且左右沿都是固定的边——各有 ≥2 个时刻贴着它、露出的字不一样
    （字在边下面滚过去）。一行原地不动的长字幕、det 切出来的一截（左沿是切点，只贴过一次）都不算。"""
    if len(ch.runs) == 1 and not (runs[ch.runs[0]].moving or runs[ch.runs[0]].scrolling):
        return False
    L, R, tol = ch.extent()
    span = False
    at_l: set[int] = set()
    at_r: set[int] = set()
    for ws in by_time(ch.placed()).values():
        lm = min(ws, key=lambda w: w.box[0])
        rm = max(ws, key=lambda w: w.box[2])
        if lm.box[0] <= L + tol:
            at_l.add(ch.pos[id(lm)][0])
        if rm.box[2] >= R - tol:
            at_r.add(ch.pos[id(rm)][1])
        span = span or (lm.box[0] <= L + tol and rm.box[2] >= R - tol)
    return span and len(at_l) >= 2 and len(at_r) >= 2


def candidate(r, W: int) -> bool:
    """这条 run 可能是横滚的一截：在动、像滑动窗口、读数不止一种，或者读数不多（进出屏的头尾、一闪的窗口）。
    原地连着读到同一句的（字幕、UI）只有贴着画面左右边时才算（走走停停的横滚停在那里）——长片里大部分 run 都是它，
    不进这一遍。纵向挪动比横向多的（片尾字幕表、滚动的列表）也不进：横滚是横着走的。
    一条 run 超过 `MARQUEE_SPAN_US` 的也不进（建轨原有的滑动判定打了 `scrolling` 的除外）：横滚的每一截露出的字几秒就换，
    同一段字挂这么久的是常驻字——原地停着的提示字，或读数时宽时窄、框沿跳过在动门的水印（原神的 `UID:…` 有时只读出数字）。
    它要是进了，后面每条来试接的 run 都要把它的全部读数重拼一遍，长片上按时长的平方变慢
    （四个建轨开关全开、顺带测时：zzz 3.7 h 直播画面右缘的竖排提示字让建轨从 104 s 变成 85 min；gi2 5.6 h 的 UID 水印连成一条 36,000 多个窗口的链，688–777 s。都不收之后两场是 121 s、91 s，正式测时）。"""
    if not r.scrolling and r.t_end - r.t_start > MARQUEE_SPAN_US:
        return False
    if r.moving and len(r.boxes) >= 2:
        dx = sum(abs((b[0] + b[2]) - (a[0] + a[2])) / 2 for (_, a), (_, b) in zip(r.boxes, r.boxes[1:]))
        dy = sum(abs((b[1] + b[3]) - (a[1] + a[3])) / 2 for (_, a), (_, b) in zip(r.boxes, r.boxes[1:]))
        if dy > dx and dy > 0.5 * r.h:
            return False
    if r.moving or r.scrolling or r.n_obs <= 2 or len({textfold.bare(x) for x in r.texts}) > 1:
        return True
    tol = MARQUEE_EDGE_TOL * r.h
    return r.box[0] <= tol or r.box[2] >= W - tol


def stitch_marquee(runs: list, W: int, frame_us: int, gap_frames: int, cuts=()) -> list:
    """入口：返回新的 run 列表（并掉的换成一条，别的原样、同一个对象），按 `build_runs` 的顺序排好。
    `cuts`：自选范围的时间切点（`regions.cuts_us`），拼接不跨过它们。"""
    tol_t = int((gap_frames + 0.5) * frame_us)
    order = sorted((i for i, r in enumerate(runs) if candidate(r, W)),
                   key=lambda i: (runs[i].t_start, runs[i].cy, runs[i].cx))
    chains: list[Chain] = []
    open_: list[int] = []
    rw = {ri: run_wins(runs[ri], ri) for ri in order}
    ctx: dict[int, list[Win]] = {}
    for ws in rw.values():
        for w in ws:
            ctx.setdefault(w.t, []).append(w)

    cont: dict[int, int] = {}                  # run → 它接得上、但已封顶的链：这条 run 另起的链是那次横滚的后段（D2）
    after: dict[int, int] = {}                 # 封顶后另起的链 → 它接着的那条链

    def attach(ri: int) -> bool:
        nonlocal open_
        r = runs[ri]
        wins = rw[ri]
        joined = False
        still = []
        for ci in open_:
            ch = chains[ci]
            if ch.t_last + tol_t < r.t_start:
                continue
            still.append(ci)
            if joined:
                continue
            capped = r.t_end - ch.t_first > MARQUEE_SPAN_US        # 链封顶（见模块说明的 D2）
            if capped and ri in cont:
                continue
            last = max(ch.runs, key=lambda j: runs[j].t_end)
            if across_cut(runs[last], r, cuts):
                continue
            if static_end(runs[last], head=False) and static_end(r, head=True):
                continue                                  # 护栏 2：静止—一跳—静止
            new = try_join(ch, ri, wins, ctx)
            if new is None:
                continue
            if capped:
                cont[ri] = ci
            else:
                chains[ci] = new
                joined = True
        open_ = still
        return joined

    # 同一时刻起头的几条 run（det 在句间把一行切成几块）一起试：接不上的等别的接上之后再试，直到没有新接上的
    k = 0
    while k < len(order):
        t0 = runs[order[k]].t_start
        batch = []
        while k < len(order) and runs[order[k]].t_start == t0:
            if rw[order[k]]:
                batch.append(order[k])
            k += 1
        progress = True
        while batch and progress:
            progress = False
            for ri in list(batch):
                if open_ and attach(ri):
                    batch.remove(ri)
                    progress = True
        for ri in batch:
            wins = rw[ri]
            st, pos = stitch(wins)
            ch = Chain([ri], wins, st, pos, set())
            ch.bad = violations(ch, ctx)
            chains.append(ch)
            open_.append(len(chains) - 1)
            if ri in cont:
                after[len(chains) - 1] = cont[ri]

    out = []
    used: set[int] = set()
    scrolls: dict[int, bool] = {}
    befores = set(after.values())
    for g in join_chains(chains, runs, tol_t, cuts):
        # D2 切开的后段只从左沿滑出、贴不到右沿，单看判不出宽：照整次滚动判（同一组切开的各段，和封顶后另起的链接着的那组）。
        # 所以拆不拆组要等继承完：没有宽链、也没接着一次横滚的组是同一条道上先后飞过的弹幕、平移，拆回各条
        scroll = any(scrolls.get(after[c], False) for c in g if c in after) or any(wide(chains[c], runs) for c in g)
        scrolls.update((c, scroll) for c in g)
        for part in ([g] if scroll else [[c] for c in g]):
            if not scroll and len(part) == 1 and len(chains[part[0]].runs) == 1:
                continue                                      # 单条窄链只有一条 run：没什么可拼的
            whole = [chains[c] for c in part]
            segs = split_span(whole, runs)
            goes_on = any(c in befores for c in part)         # 这一组封顶后还有接着滚的链
            for k, seg in enumerate(segs):
                rr = materialize(seg, runs, scroll=scroll, cut=k < len(segs) - 1 or goes_on)
                if rr is None:
                    continue
                out.append(rr)
                used.update(i for c in seg for i in c.runs)
    if not used:
        return runs
    out.extend(r for i, r in enumerate(runs) if i not in used)
    out.sort(key=lambda r: (r.t_start, r.cy, r.cx))
    return out


def join_chains(chains: list[Chain], runs: list, tol_t: int, cuts=()) -> list[list[int]]:
    """第二步：按位置把相邻几句接成一次滚动。返回接好的组（链的下标），每条链恰在一组里，按组首的起点排。
    X 只在"往左走、量得出速度"的链里找（少数），按起点扫。组里没有宽链时拆不拆，由调用方继承完横滚判定（D2 封顶后另起的链）再定。"""
    speed: dict[int, float | None] = {}
    timed: dict[int, dict[int, list[Win]]] = {}

    def bt(i: int) -> dict[int, list[Win]]:
        if i not in timed:
            timed[i] = by_time(chains[i].placed())
        return timed[i]

    def v_of(i: int) -> float | None:
        if i not in speed:
            c = chains[i]
            ppc = px_per_cw(c.placed(), c.pos) if len({w.t for w in c.placed()}) >= 2 else None
            speed[i] = slope(virtual_x0(c, ppc)) if ppc else None
        return speed[i]

    idx = sorted(range(len(chains)), key=lambda i: chains[i].t_first)
    movers = [i for i in idx if (v := v_of(i)) is not None and v < 0]
    nxt: dict[int, int] = {}
    prv: dict[int, int] = {}
    live: list[int] = []                       # 起点早于 Y、还没过期（末次观测 + 容差不早于 Y 的起点）的 X，按起点排；Y 的起点只增不减
    mi = 0
    for yi in idx:
        Y = chains[yi]
        while mi < len(movers) and chains[movers[mi]].t_first < Y.t_first:
            live.append(movers[mi])
            mi += 1
        live = [xi for xi in live if Y.t_first <= chains[xi].t_last + tol_t]
        yw = bt(yi)
        if not yw:
            continue
        yfirst = max(next(iter(yw.values())), key=lambda w: w.box[2])
        vy = v_of(yi)
        if vy is not None and vy >= 0:
            continue
        for xi in live:
            X = chains[xi]
            if xi == yi or xi in nxt:
                continue
            if across_cut(runs[max(X.runs, key=lambda j: runs[j].t_end)], runs[min(Y.runs, key=lambda j: runs[j].t_start)], cuts):
                continue
            vx_ = v_of(xi)
            if vy is not None and max(abs(vx_), abs(vy)) > MARQUEE_SPEED_RATIO * min(abs(vx_), abs(vy)):
                continue
            xw = bt(xi)
            tx = max((t for t in xw if t <= Y.t_first), default=None)
            if tx is None:
                continue
            xlast = max(xw[tx], key=lambda w: w.box[2])
            if not same_band(xlast.box, yfirst.box):
                continue
            _, Rx, tol = X.extent()
            _, Ry, _ = Y.extent()
            if yfirst.box[2] < max(Rx, Ry) - tol:
                continue                                         # Y 不是贴着右沿进来的
            if xlast.box[2] > yfirst.box[0] + tol:
                continue                                         # X 不在 Y 的左边
            if any(w.box[2] > min(u.box[0] for u in yw[t]) + tol for t in set(xw) & set(yw) for w in xw[t]):
                continue
            nxt[xi], prv[yi] = yi, xi
            break
    groups = []
    for i in idx:
        if i in prv:
            continue
        g = [i]
        while g[-1] in nxt:
            g.append(nxt[g[-1]])
        groups.append(g)
    return groups


def split_span(seg: list[Chain], runs: list) -> list[list[Chain]]:
    """D2：一组连着滚超过 `MARQUEE_SPAN_US` 的，按 run 的边界切开；每段里各条链只留落在这一段的 run 的窗口。"""
    rs = sorted({i for c in seg for i in c.runs}, key=lambda i: runs[i].t_start)
    parts: list[list[int]] = [[]]
    t0 = None
    for i in rs:
        if parts[-1] and runs[i].t_end - t0 > MARQUEE_SPAN_US:
            parts.append([])
        if not parts[-1]:
            t0 = runs[i].t_start
        parts[-1].append(i)
    if len(parts) == 1:
        return [seg]
    part_of = {i: k for k, p in enumerate(parts) for i in p}
    out: list[list[Chain]] = [[] for _ in parts]
    for c in seg:                                            # 每个窗口只分一次（不是每段把整组窗口重扫一遍）
        by_part: dict[int, list[Win]] = {}
        for w in c.wins:
            by_part.setdefault(part_of[w.run], []).append(w)
        for k, ws in sorted(by_part.items()):
            st, pos = stitch(ws)
            ps = set(parts[k])
            out[k].append(Chain([i for i in c.runs if i in ps], ws, st, pos, set()))
    return out


def materialize(seg: list[Chain], runs: list, scroll: bool, cut: bool = False):
    """一组链落成一条 run（见模块说明第三条）；`cut`：这一段在 D2 切点结束，后面还接着滚。不动它（返回 None）的：只有一条 run 又不宽的；量不出字宽的；
    整句虚框从头到尾往左挪不到一个字高的（没在横着滚：片尾字幕表里同一行被切成两条、原地换句），
    或往左挪的大半是一步跳过去的（静止—一跳—静止的 UI 换位：q-hsr-s2 的按键提示）。"""
    members = sorted({i for c in seg for i in c.runs})
    if len(members) == 1 and not scroll:
        return None
    allw = [w for c in seg for w in c.placed()]
    ppc = px_per_cw(allw, {id(w): c.pos[id(w)] for c in seg for w in c.placed()})
    if not ppc:
        return None
    offs, xs = [0.0], [virtual_x0(c, ppc) for c in seg]
    speeds = [s for c, vx in zip(seg, xs) for s in [slope(vx)] if s is not None]
    v = statistics.median(speeds) if speeds else 0.0
    for k in range(1, len(seg)):
        a, b = xs[k - 1], xs[k]
        common = sorted(set(a) & set(b))
        if common:
            d = statistics.median(b[t] - a[t] for t in common)
        elif a and b:
            ta, tb = max(a), min(b)
            d = b[tb] - (a[ta] + v * (tb - ta))
        else:
            d = ppc * (width(seg[k - 1].strip.toks()) + 1)
        offs.append(offs[-1] + d)
    # 落在前面几条链范围里的链是同一段字的重读（det 在一刻里把一行切开、切下的两个字单独成了链，fx-dev marquee-2 的「风越」）：
    # 不另接文本；整句宽取各链右端最远的（按最后一条链的右端算，整句宽会缩成到那段重读为止）
    ends = [o + ppc * width(c.strip.toks()) for o, c in zip(offs, seg)]
    text, reach = "", float("-inf")
    for c, end in zip(seg, ends):
        x = c.strip.text()
        if not x or end <= reach + ppc / 2:
            continue
        sep = "　" if text and textfold.cw(text[-1]) == 1 and textfold.cw(x[0]) == 1 else " "
        text, reach = text + sep + x if text else x, end
    wtot = max(ends)
    ys0 = statistics.median(w.box[1] for w in allw)
    ys1 = statistics.median(w.box[3] for w in allw)
    boxes = []
    for t in sorted({t for vx in xs for t in vx}):
        x0 = statistics.median(vx[t] - o for vx, o in zip(xs, offs) if t in vx)
        boxes.append((t, [round(x0, 1), ys0, round(x0 + wtot, 1), ys1]))
    travel = boxes[0][1][0] - boxes[-1][1][0]
    if travel < ys1 - ys0 or max(a[1][0] - b[1][0] for a, b in zip(boxes, boxes[1:])) > MARQUEE_HOP_SHARE * travel:
        return None
    rs = [runs[i] for i in members]
    t_end = max(r.t_end for r in rs)
    if cut and scroll and boxes[-1][0] < t_end and v:
        # 在 D2 切点结束的段：末次读数到切点之间按速度补一点，不原地停住。自然滚完的那段不补——出屏由 `trackkf` 按末次读数外推
        tl, bl = boxes[-1]
        dx = v * (t_end - tl)
        boxes.append((t_end, [round(bl[0] + dx, 1), bl[1], round(bl[2] + dx, 1), bl[3]]))
    obs = sorted(((t, x, ru, cf, b) for r in rs for t, x, ru, cf, b in zip(r.times, r.texts, r.reused, r.confs, r.oboxes)),
                 key=lambda o: o[0])
    first = min(rs, key=lambda r: r.t_start)
    last = max(rs, key=lambda r: r.t_end)
    vis = [w.box for w in allw]
    return dataclasses.replace(
        first,
        box=[min(b[0] for b in vis), min(b[1] for b in vis), max(b[2] for b in vis), max(b[3] for b in vis)],
        text=text, t_start=first.t_start, t_end=last.t_end, n_obs=len({o[0] for o in obs}),
        conf=max(r.conf for r in rs), texts=[o[1] for o in obs], times=[o[0] for o in obs],
        reused=[o[2] for o in obs], confs=[o[3] for o in obs], oboxes=[o[4] for o in obs],
        scrolling=scroll, marquee=scroll, moving=True,
        boxes=boxes, clip_start=first.clip_start, clip_end=last.clip_end,
        last=list(max(allw, key=lambda w: w.t).box), hop=None)


def slope(vx: dict[int, float]) -> float | None:
    ts = sorted(vx)
    if len(ts) < 2:
        return None
    return (vx[ts[-1]] - vx[ts[0]]) / (ts[-1] - ts[0])
