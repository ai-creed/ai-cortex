use core_lib::prelude::*;
use tools::parse_util as parse;

fn build() -> Store {
    Store::open()
}
fn main() {
    build().flush();
    parse();
    core_lib::surfaced();
    core_lib::moved::moved_fn();
    deep();
}
