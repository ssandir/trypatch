//! Lets Python call the core. Texts go in and out unchanged, so `trypatch_core::api` describes them.
use pyo3::prelude::*;

#[pymodule]
mod _core {
    use pyo3::exceptions::{PyRuntimeError, PyValueError};
    use pyo3::prelude::*;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::{Mutex, PoisonError};
    use trypatch_core::api;

    #[pyclass(frozen)]
    struct DecoratedFunction(api::DecoratedFunction);

    #[pymethods]
    impl DecoratedFunction {
        #[new]
        fn new(py: Python<'_>, options_json: &str) -> PyResult<Self> {
            call_core(py, || api::DecoratedFunction::new(options_json))?
                .map(Self)
                .map_err(PyValueError::new_err)
        }

        fn start_investigation(
            &self,
            py: Python<'_>,
            failed_call_json: &str,
        ) -> PyResult<Investigation> {
            call_core(py, || self.0.start_investigation(failed_call_json))?
                .map(|investigation| Investigation(Mutex::new(investigation)))
                .map_err(PyValueError::new_err)
        }
    }

    /// PyO3 needs the lock, because Python could use an object from several threads at once.
    #[pyclass(frozen)]
    struct Investigation(Mutex<api::Investigation>);

    #[pymethods]
    impl Investigation {
        #[pyo3(signature = (reply_json=None))]
        fn next_step(&self, py: Python<'_>, reply_json: Option<&str>) -> PyResult<String> {
            call_core(py, || {
                let mut investigation = self.0.lock().unwrap_or_else(PoisonError::into_inner);
                investigation.next_step(reply_json)
            })
        }
    }

    /// Lets other Python threads run meanwhile. A panic becomes a `RuntimeError`, because PyO3 raises it as an exception
    /// that `except Exception` doesn't catch, which would replace the consumer's original error.
    fn call_core<Returned: Send>(
        py: Python<'_>,
        call: impl FnOnce() -> Returned + Send,
    ) -> PyResult<Returned> {
        py.detach(|| catch_unwind(AssertUnwindSafe(call)))
            .map_err(|_| PyRuntimeError::new_err("The core of trypatch stopped unexpectedly"))
    }
}
