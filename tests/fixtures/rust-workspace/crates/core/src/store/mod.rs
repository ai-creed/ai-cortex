pub mod disk;

pub fn deep() {}

pub struct Store {
    pub name: String,
    pub hook: fn(u8),
}

impl Store {
    pub fn open() -> Store {
        Store { name: String::new(), hook: |_| {} }
    }
    pub fn save(&self) -> u8 {
        1
    }
    pub fn name(&self) -> &str {
        &self.name
    }
}
