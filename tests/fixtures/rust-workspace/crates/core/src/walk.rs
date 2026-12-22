pub fn helper() {}
pub fn helper_default() {}

pub trait Storage {
    fn save(&self) {}
    fn sync(&self) {
        helper_default();
    }
}
pub struct DiskStorage;
impl Storage for DiskStorage {
    fn save(&self) {
        helper();
    }
}
pub struct MemStorage;
impl Storage for MemStorage {
    fn save(&self) {}
    fn sync(&self) {}
}
pub struct LazyStorage;
impl Storage for LazyStorage {}

pub fn run(storage: &dyn Storage) {
    storage.save();
}
pub fn known_default() {
    LazyStorage.save();
}
pub fn run_sync(storage: &dyn Storage) {
    storage.sync();
}
pub fn known_sync() {
    LazyStorage.sync();
}
impl std::fmt::Display for DiskStorage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("disk")
    }
}

pub fn pass(_: ()) {}
pub fn by_name() -> Vec<()> {
    std::iter::once(()).map(pass).collect()
}
pub struct Config {
    #[cfg_attr(any(), serde(default = "default_limit"))]
    pub limit: u8,
}
pub fn default_limit() -> u8 {
    1
}
const _: () = assert!(sized());
pub const fn sized() -> bool {
    true
}
