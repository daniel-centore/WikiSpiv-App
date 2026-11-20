import React, { Component } from 'react';
import {
    View,
    PanResponder,
    ViewProps,
    GestureResponderEvent,
    PanResponderGestureState,
    ScrollView,
    LayoutChangeEvent,
    NativeScrollEvent,
    NativeSyntheticEvent,
    OpaqueColorValue,
    ScrollViewInstance,
    ViewInstance,
} from 'react-native';
import { store, updateZoom } from "../store/store";
import { Unsubscribe } from 'redux';
import MatrixMath from '../utils/MatrixMath';


interface IProps extends ViewProps {
    minScale: number,
    maxScale: number,
    backgroundColor?: string | OpaqueColorValue | undefined,
}

interface IState {
    scale: number,
    childrenWidth: number,
    childrenHeight: number,
    fullWidth: number,
    fullHeight: number,
    forceChildrenLayout: number,
}

// Based on https://github.com/GuoChen-WHU/react-native-pinch-zoom-view/blob/master/index.js

export default class ZoomableView extends Component<IProps> {

    // The default height and width of the container, which is defined to be
    // so absurdly large that the children will never be larger and the container
    // can then be immediately resized to the children
    DEFAULT_SIZE = 10000;

    static defaultProps = {
        minScale: 0.5,
        maxScale: 2
    };

    gestureHandlers: any;
    startDistance: number;
    lastScale: React.MutableRefObject<number | null>;
    unsubscribe = null as Unsubscribe | null;

    // Previously this was stored as regular react state, but there seems
    // to be an issue with race conditions and setting state in the latest react version
    myState: IState;

    // Kludge for working around rounding errors in iOS
    // This would cause a cascading effect where a slight decrease in size
    // would cause children recomputation which would cause 
    static EPISON = 1;

    constructor(props: IProps) {
        super(props);
        this.myState = {
            scale: store.getState().zoomScale,
            childrenWidth: this.DEFAULT_SIZE,
            childrenHeight: this.DEFAULT_SIZE,
            fullWidth: this.DEFAULT_SIZE,
            fullHeight: this.DEFAULT_SIZE,
            forceChildrenLayout: 0,
        };

        this.lastScale = React.createRef();
        this.lastScale.current = store.getState().zoomScale;

        this.startDistance = 0;
        this.gestureHandlers = PanResponder.create({
            onStartShouldSetPanResponder: this._handleStartShouldSetPanResponder,
            onMoveShouldSetPanResponder: this._handleMoveShouldSetPanResponder,
            // Claim two-finger gestures in the capture phase, before the scroll views
            // inside us can claim them
            onStartShouldSetPanResponderCapture: this._handleCaptureTwoFingers,
            onMoveShouldSetPanResponderCapture: this._handleCaptureTwoFingers,
            onPanResponderStart: this._handlePanResponderStart,
            onPanResponderGrant: this._handlePanResponderStart,
            onPanResponderMove: this._handlePanResponderMove,
            onPanResponderRelease: this._handlePanResponderEnd,
            onPanResponderTerminate: this._handlePanResponderEnd,
            // Don't let the scroll views take the gesture over in the middle of a pinch
            onPanResponderTerminationRequest: evt => !this.pinching,
            // While pinching we drive the scroll position ourselves (to keep the zoom
            // centered on the fingers), so stop the native scroll views from also
            // panning. Single-finger scrolling never grants this responder.
            onShouldBlockNativeResponder: evt => true,
        });
    }

    mounted = false;

    // Only re-render while mounted, and only if something actually changed
    _setMyState(update: Partial<IState>) {
        const next = { ...this.myState, ...update };
        const changed = (Object.keys(update) as (keyof IState)[])
            .some(key => next[key] !== this.myState[key]);
        this.myState = next;
        if (changed && this.mounted) {
            this.forceUpdate();
        }
    }

    componentDidMount() {
        this.mounted = true;
        // Subscribe here rather than in the constructor so we never leak a
        // subscription from a render that React discards before mounting
        this.unsubscribe = store.subscribe(() => {
            this._setMyState({ scale: store.getState().zoomScale });
        });
        this._setMyState({ scale: store.getState().zoomScale });
        // The first measurement can happen while the screen is still sliding in,
        // so measure again once the transition has finished
        this.measureTimeout = setTimeout(() => this._measureWrapper(), 600);
    }

    measureTimeout: ReturnType<typeof setTimeout> | null = null;

    componentWillUnmount() {
        this.mounted = false;
        if (this.measureTimeout) {
            clearTimeout(this.measureTimeout);
            this.measureTimeout = null;
        }
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
    }

    _handleStartShouldSetPanResponder = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        // don't respond to single touch to avoid shielding click on child components
        return false;
    };

    _handleCaptureTwoFingers = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        return (e.nativeEvent.touches?.length ?? 0) >= 2;
    };

    _handleMoveShouldSetPanResponder = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        return gestureState.numberActiveTouches === 2;
    };

    // True while a two-finger pinch is in progress
    pinching = false;

    // Scroll views (outer = vertical, inner = horizontal) and their current offsets
    outerScrollRef = React.createRef<ScrollViewInstance>();
    innerScrollRef = React.createRef<ScrollViewInstance>();
    scrollX = 0;
    scrollY = 0;

    // Position of this view in the window, so touch pageX/pageY can be converted
    // into coordinates relative to the visible area
    wrapperRef = React.createRef<ViewInstance>();
    wrapperX = 0;
    wrapperY = 0;

    // Point of the (unscaled) content that should stay under the fingers while pinching
    pinchAnchor = { x: 0, y: 0 };

    // Scroll position to apply once the next render (with the new scale) has committed
    pendingScroll: { x: number, y: number } | null = null;

    _onOuterScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        this.scrollY = e.nativeEvent.contentOffset.y;
    }

    _onInnerScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        this.scrollX = e.nativeEvent.contentOffset.x;
    }

    _onWrapperTouchStart = () => {
        this._measureWrapper();
    }

    _measureWrapper() {
        this.wrapperRef.current?.measureInWindow((x, y) => {
            if (Number.isFinite(x) && Number.isFinite(y)) {
                this.wrapperX = x;
                this.wrapperY = y;
            }
        });
    }

    // Midpoint of the first two touches, relative to the visible area of this view
    _focalPoint(e: GestureResponderEvent) {
        const touches = e.nativeEvent.touches;
        return {
            x: (touches[0].pageX + touches[1].pageX) / 2 - this.wrapperX,
            y: (touches[0].pageY + touches[1].pageY) / 2 - this.wrapperY,
        };
    }

    componentDidUpdate() {
        const target = this.pendingScroll;
        if (target === null) {
            return;
        }
        this.pendingScroll = null;
        // Applied after the render with the new scale so the content is already
        // big enough to scroll to the target
        this.innerScrollRef.current?.scrollTo({ x: target.x, animated: false });
        this.outerScrollRef.current?.scrollTo({ y: target.y, animated: false });
        this.scrollX = target.x;
        this.scrollY = target.y;
    }

    // Distance between the first two touches of this event, or null if the event
    // doesn't actually carry two touches.
    //
    // gestureState.numberActiveTouches can disagree with nativeEvent.touches for a
    // given event (e.g. while a finger is lifting or landing). Reading touches[1]
    // based on numberActiveTouches threw "Cannot read property 'pageX' of undefined",
    // which is a fatal crash in release builds.
    static _pinchDistance(e: GestureResponderEvent): number | null {
        const touches = e.nativeEvent.touches;
        if (!touches || touches.length < 2 || !touches[0] || !touches[1]) {
            return null;
        }
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        const distance = Math.sqrt(dx * dx + dy * dy);
        return Number.isFinite(distance) && distance > 0 ? distance : null;
    }

    _beginPinch(distance: number, e: GestureResponderEvent) {
        this.startDistance = distance;
        this.lastScale.current = this.myState.scale;
        this.pinching = true;

        // Remember which point of the content is under the fingers. Content is
        // anchored at the top-left, so content point c is drawn at c * scale.
        const scale = this.myState.scale;
        const focal = this._focalPoint(e);
        this.pinchAnchor = {
            x: (this.scrollX + focal.x) / scale,
            y: (this.scrollY + focal.y) / scale,
        };
    }

    _endPinch() {
        this.pinching = false;
        this.lastScale.current = this.myState.scale;
    }

    _handlePanResponderStart = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        const distance = ZoomableView._pinchDistance(e);
        if (distance !== null) {
            this._beginPinch(distance, e);
            e.preventDefault();
            e.stopPropagation();
        }
    };

    _handlePanResponderEnd = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        this._endPinch();
        store.dispatch({ type: updateZoom.toString(), payload: this.myState.scale })
    };

    _handlePanResponderMove = (
        e: GestureResponderEvent,
        gestureState: PanResponderGestureState,
    ) => {
        const distance = ZoomableView._pinchDistance(e);
        if (distance === null) {
            // Down to one finger: stop pinching, and restart cleanly if a second
            // finger comes back
            if (this.pinching) {
                this._endPinch();
            }
            return;
        }
        if (!this.pinching) {
            // Second finger just landed (or the start event didn't have both touches)
            this._beginPinch(distance, e);
        } else {
            const rawScale = (distance / this.startDistance) * (this.lastScale.current ?? 1);
            if (Number.isFinite(rawScale)) {
                // Clamp rather than ignore out-of-range values so the content still
                // follows the fingers at the zoom limits
                const scale = Math.min(Math.max(rawScale, this.props.minScale), this.props.maxScale);

                // Scroll so the anchored content point stays under the fingers' midpoint
                const state = this.myState;
                const focal = this._focalPoint(e);
                const contentWidth = Math.max(state.childrenWidth * scale, state.fullWidth);
                const contentHeight = Math.max(state.childrenHeight * scale, state.fullHeight);
                const maxX = Math.max(0, contentWidth - state.fullWidth);
                const maxY = Math.max(0, contentHeight - state.fullHeight);
                this.pendingScroll = {
                    x: Math.min(Math.max(this.pinchAnchor.x * scale - focal.x, 0), maxX),
                    y: Math.min(Math.max(this.pinchAnchor.y * scale - focal.y, 0), maxY),
                };

                if (scale !== state.scale) {
                    this._setMyState({ scale });
                } else {
                    // No re-render needed, but still follow the fingers
                    this.componentDidUpdate();
                }
            }
        }
        e.preventDefault();
        e.stopPropagation();
    };

    _childrenOnLayout = (event: LayoutChangeEvent) => {
        //
        // == Kinda gross code ahead ==
        //
        // If the size increases, that could mean that, e.g., a line of text has gotten
        // longer and because of the small container, it wrapped. By resetting the view
        // size to very large, it gives it the opportunity to shrink back down to the
        // "right" size again without any wrapping.
        //
        // Long term we should build a better container unit which doesn't have
        // any bounds to cause wrapping. For now we'll continue using the ScrollViews.
        //
        // Switching "Циганочка морганочка" or "А до мене Яків приходив"
        // between non-phonetic and phonetic is a good test case for this
        //
        const EPSILON = 1;
        let width = event.nativeEvent.layout.width;
        let height = event.nativeEvent.layout.height;
        let forceChildrenLayout = this.myState.forceChildrenLayout;
        if (event.nativeEvent.layout.height > this.myState.childrenHeight + EPSILON
            || event.nativeEvent.layout.width > this.myState.childrenWidth + EPSILON) {
            width = this.DEFAULT_SIZE;
            height = this.DEFAULT_SIZE;

            // This is necessary so if the container size increase doesn't trigger
            // _childrenOnLayout to run again (i.e. if this was a false alarm) it
            // forces it to trigger anyways. Otherwise we end up with an ENORMOUS container.
            forceChildrenLayout++;
        }

        this._setMyState({
            childrenWidth: width,
            childrenHeight: height,
            forceChildrenLayout,
        });
    }

    _wrapperOnLayout = (event: LayoutChangeEvent) => {
        this._measureWrapper();
        this._setMyState({
            fullWidth: event.nativeEvent.layout.width,
            fullHeight: event.nativeEvent.layout.height,
        });
    }

    render() {
        const state = this.myState;
        const scale = state.scale;

        const innerWidth = Math.max(state.childrenWidth * scale, state.fullWidth);
        const innerHeight = Math.max((state.childrenHeight * scale), state.fullHeight);

        return (
            <View
                {...this.gestureHandlers.panHandlers}
                ref={this.wrapperRef}
                onLayout={this._wrapperOnLayout}
                // Re-measure whenever a finger lands: the position from onLayout can be
                // stale (e.g. measured mid-way through the screen's slide-in animation)
                onTouchStart={this._onWrapperTouchStart}
                style={{
                    backgroundColor: this.props.backgroundColor,
                    flex: 1,
                }}
            >
                {/*
                  TODO: Come up with something better than nested scroll views, might need
                        native code. Panning only works horizontally or vertically, not
                        diagonally, with this, which feels kind of crappy.
                */}
                <ScrollView
                    ref={this.outerScrollRef}
                    directionalLockEnabled
                    onScroll={this._onOuterScroll}
                    scrollEventThrottle={16}
                >
                <ScrollView
                    ref={this.innerScrollRef}
                    horizontal
                    nestedScrollEnabled
                    directionalLockEnabled
                    onScroll={this._onInnerScroll}
                    scrollEventThrottle={16}
                >
                    <View
                        style={{
                            height: innerHeight,
                            width: innerWidth,
                            minHeight: innerHeight,
                            minWidth: innerWidth,
                        }}
                    >
                        <View
                            style={[
                                this.props.style,
                                {
                                    height: state.childrenHeight + ZoomableView.EPISON,
                                    width: state.childrenWidth + ZoomableView.EPISON,
                                    backgroundColor: this.props.backgroundColor,
                                    transform: [
                                        {
                                            matrix: this._transformScale(
                                                scale,
                                                state.childrenWidth,
                                                state.childrenHeight,
                                            ),
                                        }
                                    ],
                                }]}
                        >
                            <View
                                key={'children_'+state.forceChildrenLayout}
                                onLayout={this._childrenOnLayout}
                                style={{
                                    alignSelf: 'flex-start',
                                    // backgroundColor: 'rgb(0,0,255)',
                                    backgroundColor: this.props.backgroundColor,
                                }}
                            >
                                {this.props.children}
                            </View>
                        </View>
                    </View>
                </ScrollView>
                </ScrollView>
            </View>
        );
    }

    // Based on https://stackoverflow.com/a/56801836/998251
    _transformScale(scaleBy: number, width: number, height: number) {
        const matrix = MatrixMath.createIdentityMatrix();
        const toScale = this._getScale(scaleBy);

        this._transformOrigin(matrix, {
            x: (width * scaleBy - width) / 2,
            y: (height * scaleBy - height) / 2,
            z: 0
        });

        MatrixMath.multiplyInto(matrix, matrix, toScale);
        return matrix;
    }

    _getScale(x: number) {
        return [
            x, 0, 0, 0,
            0, x, 0, 0,
            0, 0, x, 0,
            0, 0, 0, 1
        ];
    }

    _transformOrigin(matrix: any, origin: { x: number, y: number, z: number }) {
        const { x, y, z } = origin;

        const translate = MatrixMath.createIdentityMatrix();
        MatrixMath.reuseTranslate3dCommand(translate, x, y, z);
        MatrixMath.multiplyInto(matrix, translate, matrix);
    }

}
