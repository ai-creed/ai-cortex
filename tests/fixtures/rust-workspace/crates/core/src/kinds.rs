pub fn free() {}
pub struct Plain {
    pub field: u8,
    r#type: u8,
}
pub struct Tuple(pub u8);
pub union Bits {
    pub low: u8,
}
pub enum Shape {
    Dot,
    Boxed { side: u8 },
    Pair(u8),
}
pub trait Draw {
    type Out;
    const SIDES: u8;
    fn draw(&self) -> u8;
    fn make() -> u8
    where
        Self: Sized,
    {
        0
    }
}
pub type Alias = Plain;
pub const LIMIT: u8 = 1;
pub static NAME: &str = "n";
const _: () = ();
impl Plain {
    pub const MAX: u8 = 2;
    pub fn new() -> Self {
        Plain { field: 1, r#type: 2 }
    }
    fn size(&self) -> u8 {
        self.field + self.r#type
    }
}
impl Draw for Plain {
    type Out = u8;
    const SIDES: u8 = 4;
    fn draw(&self) -> u8 {
        self.size()
    }
}
pub mod inner {
    pub fn helper() {}
    pub(crate) fn hidden() {}
    fn private() {
        hidden();
    }
    pub fn uses_private() {
        private();
    }
}
#[macro_export]
macro_rules! shout {
    () => {};
}
macro_rules! whisper {
    () => {};
}
extern "C" {
    fn abs(x: i32) -> i32;
}
pub trait Loud {
    fn loud(&self) -> u8;
}
impl Loud for str {
    fn loud(&self) -> u8 {
        1
    }
}
impl Loud for Vec<u8> {
    fn loud(&self) -> u8 {
        2
    }
}
impl Loud for [u8] {
    fn loud(&self) -> u8 {
        3
    }
}
impl Loud for (u8, u8) {
    fn loud(&self) -> u8 {
        4
    }
}
impl<'a> Loud for &'a bool {
    fn loud(&self) -> u8 {
        5
    }
}
pub trait Blanket {
    fn blank(&self) {}
}
impl<T: Copy> Blanket for T {
    fn blank(&self) {}
}
pub fn outer() -> i32 {
    fn free() {}
    struct Hidden;
    let _ = Hidden;
    free();
    whisper!();
    unsafe { abs(1) }
}
