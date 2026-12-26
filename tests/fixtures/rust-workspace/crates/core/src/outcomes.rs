use crate::kinds::Loud;
use crate::store::{deep, Store};

pub trait Base {
    fn base(&self) {}
}
pub trait Port: Base {
    fn send(&self);
    fn ping(&self) {}
}
pub struct Wire;
impl Base for Wire {}
impl Port for Wire {
    fn send(&self) {}
}
#[derive(Clone)]
pub struct Item;

pub fn row_path() {
    crate::store::deep();
    deep();
}
pub fn row_receiver(store: &Store) {
    store.save();
}
pub fn row_default(wire: &Wire) {
    wire.ping();
}
pub fn row_dyn(port: &dyn Port) {
    port.send();
}
pub fn row_impl(port: impl Port) {
    port.send();
}
pub fn row_generic<P: Port>(port: P) {
    port.send();
    port.base();
}
pub fn row_external(text: &str) {
    text.loud();
}
pub fn row_local(store: &Store, call_me: fn()) {
    fn deep() {}
    let save = || {};
    deep();
    save();
    call_me();
    (store.hook)(1);
}
pub fn row_outside(item: &Item, text: &str) {
    let _ = item.clone();
    let _ = text.trim();
    std::mem::drop(1);
}
pub fn row_unproved<T: Into<Store>>(item: T) {
    let store = item.into();
    let mystery = std::iter::empty().next().unwrap_or(store);
    mystery.save();
}
mod left {
    pub fn pick() {}
}
mod right {
    pub fn pick() {}
}
#[cfg(any())]
use left::pick;
#[cfg(not(any()))]
use right::pick;
pub fn row_ambiguous() {
    pick();
}
