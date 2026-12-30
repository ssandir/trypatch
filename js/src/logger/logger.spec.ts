import type { LoggerLike } from './logger'
import { Logger } from './logger'

function createMockLogger (overrides: Partial<LoggerLike> = {}): LoggerLike {
    return {
        log: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        ...overrides,
    }
}

describe('Logger', () => {
    it('should default to high verbosity and log all arguments', () => {
        const loggerLike = createMockLogger()
        const logger = new Logger({ logger: loggerLike })

        logger.info('message', { detail: true }, 42)

        expect(loggerLike.info).toHaveBeenCalledWith('[ssandir/trypatch] message', { detail: true }, 42)
    })

    it('should log only the first argument in low verbosity mode', () => {
        const loggerLike = createMockLogger()
        const logger = new Logger({
            logger: loggerLike,
            verbosity: 'low',
        })

        logger.error('message', { detail: true }, 42)

        expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] message')
        expect(loggerLike.error).toHaveBeenCalledTimes(1)
    })

    it('should put the prefix before a non-string first argument instead of into it', () => {
        const loggerLike = createMockLogger()
        const error = new Error('boom')

        new Logger({ logger: loggerLike }).warn(error, 'detail')
        new Logger({ logger: loggerLike, verbosity: 'low' }).warn(error, 'detail')

        expect(loggerLike.warn).toHaveBeenNthCalledWith(1, '[ssandir/trypatch]', error, 'detail')
        expect(loggerLike.warn).toHaveBeenNthCalledWith(2, '[ssandir/trypatch]', error)
    })

    it('should stay silent when no logger is provided', () => {
        const logger = new Logger()

        expect(() => {
            logger.log('log')
            logger.info('info')
            logger.warn('warn')
            logger.error('error')
            logger.debug('debug')
        }).not.toThrow()
    })

    it('should expose standard logger methods', () => {
        const loggerLike = createMockLogger()
        const logger = new Logger({ logger: loggerLike })

        logger.log('log')
        logger.info('info')
        logger.warn('warn')
        logger.error('error')
        logger.debug('debug')

        expect(loggerLike.log).toHaveBeenCalledWith('[ssandir/trypatch] log')
        expect(loggerLike.info).toHaveBeenCalledWith('[ssandir/trypatch] info')
        expect(loggerLike.warn).toHaveBeenCalledWith('[ssandir/trypatch] warn')
        expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] error')
        expect(loggerLike.debug).toHaveBeenCalledWith('[ssandir/trypatch] debug')
    })
})
