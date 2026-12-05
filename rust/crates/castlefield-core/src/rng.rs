/// Deterministic Mulberry32 PRNG matching JS `mulberry32(seed)`.
#[derive(Debug, Clone)]
pub struct Mulberry32 {
    state: u32,
}

impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Self { state: seed }
    }

    /// 今の内部の値（`Mulberry32::new(state)` で同じ続きを作り直せる。サーバーが CPU の乱数を保存するのに使う）
    pub fn state(&self) -> u32 {
        self.state
    }

    pub fn next_u32(&mut self) -> u32 {
        self.state = self.state.wrapping_add(0x6D2B_79F5);
        let mut t = self.state ^ (self.state >> 15);
        t = t.wrapping_mul(self.state | 1);
        // JS: t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        t ^ (t >> 14)
    }

    pub fn next_f64(&mut self) -> f64 {
        (self.next_u32() as f64) / 4_294_967_296.0
    }

    /// 0..len の整数。len が1以下なら乱数を使わない（JS で `n === 1 ? 0 : Math.floor(rng() * n)` と書いた所・CPU・ガチャ用）
    pub fn next_usize(&mut self, len: usize) -> usize {
        if len <= 1 {
            return 0;
        }
        ((self.next_f64() * (len as f64)).floor() as usize).min(len - 1)
    }

    /// JS の `Math.floor(rng() * len)` と同じ：len が1でも乱数を1つ使う（使わないと、そのあとの並びが JS とずれる）。len が0なら使わない
    pub fn pick_index(&mut self, len: usize) -> usize {
        if len == 0 {
            return 0;
        }
        ((self.next_f64() * (len as f64)).floor() as usize).min(len - 1)
    }

    pub fn roll_d6(&mut self) -> u32 {
        (self.next_usize(6) + 1) as u32
    }
}

#[cfg(test)]
mod tests {
    use super::Mulberry32;

    /// pick_index は len 1 でも乱数を1つ使う（JS の Math.floor(rng() * 1)）。next_usize は使わない
    #[test]
    fn pick_index_consumes_like_js() {
        let mut a = Mulberry32::new(7);
        let mut b = Mulberry32::new(7);
        assert_eq!(a.pick_index(1), 0);
        b.next_u32();
        assert_eq!(a.next_u32(), b.next_u32());
        let mut c = Mulberry32::new(7);
        let mut d = Mulberry32::new(7);
        assert_eq!(c.next_usize(1), 0);
        assert_eq!(c.next_u32(), d.next_u32());
        assert_eq!(Mulberry32::new(3).pick_index(0), 0);
    }

    /// JS の mulberry32（tests/helpers.js・js/main.js）と同じ値になる（node で出した値）
    #[test]
    fn matches_js_mulberry32() {
        let cases: [(u32, [u32; 4]); 4] = [
            (0, [1144304738, 1416247, 958946056, 627933444]),
            (11, [2197249643, 2276102492, 2611849345, 2534707746]),
            (42, [2581720956, 1925393290, 3661312704, 2876485805]),
            (123456789, [1107202814, 4169434471, 3372958138, 885470128]),
        ];
        for (seed, want) in cases {
            let mut r = Mulberry32::new(seed);
            let got = [r.next_u32(), r.next_u32(), r.next_u32(), r.next_u32()];
            assert_eq!(got, want, "seed {seed}");
        }
    }
}
