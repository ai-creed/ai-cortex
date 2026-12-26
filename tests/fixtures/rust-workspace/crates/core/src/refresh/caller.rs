use super::hub::Hub;

pub fn call_side(hub: &Hub) {
    hub.make().go();
}
