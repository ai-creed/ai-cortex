use super::hub::Hub;
use super::sides::{Left, Right};

impl Hub {
    pub fn make(&self) -> Left {
        Left
    }
    pub fn other(&self) -> Right {
        Right
    }
}
