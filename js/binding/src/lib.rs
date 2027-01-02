//! Lets JavaScript call the core. Texts go in and out unchanged, so `trypatch_core::api` describes them.
use trypatch_core::api;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct DecoratedFunction(api::DecoratedFunction);

#[wasm_bindgen]
impl DecoratedFunction {
    #[wasm_bindgen(constructor)]
    pub fn new(options_json: &str) -> Result<Self, JsError> {
        api::DecoratedFunction::new(options_json)
            .map(Self)
            .map_err(|message| JsError::new(&message))
    }

    #[wasm_bindgen(js_name = startInvestigation)]
    pub fn start_investigation(&self, failed_call_json: &str) -> Result<Investigation, JsError> {
        self.0
            .start_investigation(failed_call_json)
            .map(Investigation)
            .map_err(|message| JsError::new(&message))
    }
}

#[wasm_bindgen]
pub struct Investigation(api::Investigation);

#[wasm_bindgen]
impl Investigation {
    #[wasm_bindgen(js_name = nextStep)]
    pub fn next_step(&mut self, reply_json: Option<String>) -> String {
        self.0.next_step(reply_json.as_deref())
    }
}
