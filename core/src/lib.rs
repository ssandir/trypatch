//! Decides what an investigation does next. The language libraries do it: nothing here performs I/O.
pub mod api;
mod checked_options;
mod conversation;
mod expressions;
mod investigation;
mod memory;
mod options;
mod outcome;
mod providers;
mod shared;
mod steps;
