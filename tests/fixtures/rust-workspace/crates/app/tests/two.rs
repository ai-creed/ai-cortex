mod common;

#[test]
fn uses_setup() {
    assert_eq!(common::setup(), 1);
}
