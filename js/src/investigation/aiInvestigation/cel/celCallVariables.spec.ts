import { mockCallTiming } from '../../../test/mockCallTiming'
import { mockMethodDescriptor } from '../../../test/mockMethodDecoratorContext'
import { buildInvestigationContext } from '../../investigationContext'
import { buildCelCallVariables } from './celCallVariables'

describe('buildCelCallVariables', () => {
    function variablesFor (error: unknown, sanitizedArgs: unknown[]): ReturnType<typeof buildCelCallVariables> {
        return buildCelCallVariables(buildInvestigationContext(error, mockMethodDescriptor('getQuote'), undefined, ['raw'], mockCallTiming()), sanitizedArgs)
    }

    it('should turn an error into its name, message, own properties and cause, without its stack', () => {
        class HttpError extends Error {
            status = 429
        }
        const error = new HttpError('Too many requests', { cause: new TypeError('socket closed') })

        expect(variablesFor(error, []).error).toStrictEqual({
            name: 'Error',
            message: 'Too many requests',
            cause: { name: 'TypeError', message: 'socket closed' },
            status: 429,
        })
    })

    it('should use the sanitized args and keep only data properties, never invoking getters', () => {
        const total = jest.fn(() => 5)
        class Order {
            id = 'o-1'
            get total (): number {
                return total()
            }
        }

        const { args, methodName } = variablesFor(new Error('boom'), [new Order(), new Map([['region', 'eu']]), new Set([1])])

        expect(args).toStrictEqual([{ id: 'o-1' }, { region: 'eu' }, [1]])
        expect(methodName).toBe('getQuote')
        expect(total).not.toHaveBeenCalled()
    })

    it('should cut off self-references and skip proxies', () => {
        const order: Record<string, unknown> = { id: 'o-1', proxy: new Proxy({}, {}) }
        order['self'] = order

        expect(variablesFor(new Error('boom'), [order]).args).toStrictEqual([{ id: 'o-1', proxy: null, self: null }])
    })
})
