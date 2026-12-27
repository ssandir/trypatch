//! Decides what an investigation does next. The language libraries do it: nothing here performs I/O.
pub mod api;
mod conversation;
mod investigation;
mod json_text;
mod options;
mod outcome;
mod providers;
mod steps;
mod tools;
