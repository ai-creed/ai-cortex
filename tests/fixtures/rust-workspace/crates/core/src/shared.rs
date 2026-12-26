pub fn helper() {}
pub fn helper_two() {}
pub fn helper_three() {}
pub trait Storage {
    fn save(&self);
}
pub struct X;
impl X {
    pub fn save(&self) {
        helper_two();
    }
}
impl Storage for X {
    fn save(&self) {
        helper();
    }
}
impl From<u8> for X {
    fn from(_: u8) -> X {
        helper_three();
        X
    }
}
impl From<u16> for X {
    fn from(_: u16) -> X {
        X
    }
}
pub fn entry(x: &X) {
    x.save();
}
pub fn entry_named(x: &X) {
    <X as Storage>::save(x);
}
pub fn entry_dyn(s: &dyn Storage) {
    s.save();
}
pub fn entry_from() {
    let _ = X::from(1u8);
}
