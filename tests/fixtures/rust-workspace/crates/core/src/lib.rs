pub mod busy;
pub mod kinds;
pub mod macros;
pub mod outcomes;
pub mod refresh;
pub mod shared;
pub mod store;
pub mod walk;
#[path = "odd/place.rs"]
pub mod moved;

mod chain {
    pub use self::middle::deep;
    pub mod middle {
        pub use crate::store::deep;
    }
}
pub use chain::deep as surfaced;

pub mod prelude {
    pub use crate::store::*;
}

#[cfg(any())]
mod undeclared {
    pub fn asks_undeclared() {
        util::parse_util();
    }
}
