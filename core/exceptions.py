class LLMGatewayError(Exception):
    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        fatal: bool = False,
        status_code: int | None = None,
        retryable: bool = False,
    ):
        super().__init__(message)
        self.code = code
        self.fatal = fatal
        self.status_code = status_code
        self.retryable = retryable

class JsonRepairError(Exception):
    pass

class SkillNotFoundError(Exception):
    pass

class UnsupportedFormatError(Exception):
    pass

class GateNotPassedException(Exception):
    pass

class ProjectNotFoundError(Exception):
    pass
