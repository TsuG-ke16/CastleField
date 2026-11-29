/// Deterministic Mulberry32 PRNG matching JS `mulberry32(seed)`.
#[derive(Debug, Clone)]
pub struct Mulberry32 {
    state: u32,
}

impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Self { state: seed }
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

    pub fn next_usize(&mut self, len: usize) -> usize {
        if len <= 1 {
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
