macro_rules! probe {
    ($e:expr) => {
        $e
    };
}
pub fn busy() {}
pub fn many() {
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
    probe!(busy());
}
